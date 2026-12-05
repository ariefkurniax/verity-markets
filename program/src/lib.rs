//! Verity Markets — binary prediction markets with evidence-backed optimistic
//! resolution on Solana (native program, manual little-endian encoding).
//!
//! Layouts, instruction tags, validation and bond/fee rules follow
//! hidden_files/build-spec.md exactly.

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    clock::Clock,
    entrypoint,
    entrypoint::ProgramResult,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
};
use solana_system_interface::{instruction as system_instruction, program as system_program};

entrypoint!(process_instruction);

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

pub const MARKET_DISCRIMINATOR: &[u8; 8] = b"VERITYM1";
pub const POSITION_DISCRIMINATOR: &[u8; 8] = b"VERITYP1";

pub const MARKET_LEN: usize = 535;
pub const POSITION_LEN: usize = 90;

pub const QUESTION_MAX: usize = 128;
pub const CATEGORY_MAX: usize = 32;
pub const EVIDENCE_URI_MAX: usize = 128;

pub const MAX_CREATOR_FEE_BPS: u16 = 500;
pub const MIN_DISPUTE_SECS: i64 = 60;
pub const BPS_DENOMINATOR: u128 = 10_000;

pub const SIDE_NO: u8 = 0;
pub const SIDE_YES: u8 = 1;
pub const OUTCOME_NONE: u8 = 255;

pub const STATUS_OPEN: u8 = 0;
pub const STATUS_PROPOSED: u8 = 1;
pub const STATUS_DISPUTED: u8 = 2;
pub const STATUS_RESOLVED: u8 = 3;
pub const STATUS_CANCELLED: u8 = 4;

// Market field offsets (little-endian, fixed size).
mod mkt {
    pub const DISC: usize = 0;
    pub const CREATOR: usize = 8;
    pub const RESOLVER: usize = 40;
    pub const ARBITER: usize = 72;
    pub const MARKET_ID: usize = 104;
    pub const QUESTION_LEN: usize = 112;
    pub const QUESTION: usize = 113;
    pub const CATEGORY_LEN: usize = 241;
    pub const CATEGORY: usize = 242;
    pub const CLOSE_TS: usize = 274;
    pub const DISPUTE_SECS: usize = 282;
    pub const CREATED_TS: usize = 290;
    pub const YES_POOL: usize = 298;
    pub const NO_POOL: usize = 306;
    pub const BETTOR_COUNT: usize = 314;
    pub const STATUS: usize = 318;
    pub const PROPOSED_OUTCOME: usize = 319;
    pub const FINAL_OUTCOME: usize = 320;
    pub const PROPOSED_TS: usize = 321;
    pub const EVIDENCE_HASH: usize = 329;
    pub const EVIDENCE_URI_LEN: usize = 361;
    pub const EVIDENCE_URI: usize = 362;
    pub const BOND_AMOUNT: usize = 490;
    pub const DISPUTER: usize = 498;
    pub const CREATOR_FEE_BPS: usize = 530;
    pub const FEE_CLAIMED: usize = 532;
    pub const BUMP: usize = 533;
    pub const VAULT_BUMP: usize = 534;
}

// Position field offsets.
mod pos {
    pub const DISC: usize = 0;
    pub const MARKET: usize = 8;
    pub const BETTOR: usize = 40;
    pub const YES_AMOUNT: usize = 72;
    pub const NO_AMOUNT: usize = 80;
    pub const CLAIMED: usize = 88;
    pub const BUMP: usize = 89;
}

// ---------------------------------------------------------------------------
// Errors (distinct custom codes)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(u32)]
pub enum VerityError {
    InvalidInstruction = 0,
    InvalidArgument = 1,
    BettingClosed = 2,
    Unauthorized = 3,
    InvalidStatus = 4,
    DisputeWindowExpired = 5,
    DisputeWindowOpen = 6,
    AlreadyClaimed = 7,
    ArithmeticOverflow = 8,
    InvalidPda = 9,
    InvalidAccount = 10,
    FeeAlreadyClaimed = 11,
    ZeroAmount = 12,
    TooEarly = 13,
    MarketAlreadyExists = 14,
}

impl From<VerityError> for ProgramError {
    fn from(e: VerityError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

type VResult<T> = Result<T, ProgramError>;

fn err<T>(e: VerityError) -> VResult<T> {
    Err(e.into())
}

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------

fn read_u8(d: &[u8], off: usize) -> u8 {
    d[off]
}
fn read_u16(d: &[u8], off: usize) -> u16 {
    u16::from_le_bytes(d[off..off + 2].try_into().unwrap())
}
fn read_u32(d: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(d[off..off + 4].try_into().unwrap())
}
fn read_u64(d: &[u8], off: usize) -> u64 {
    u64::from_le_bytes(d[off..off + 8].try_into().unwrap())
}
fn read_i64(d: &[u8], off: usize) -> i64 {
    i64::from_le_bytes(d[off..off + 8].try_into().unwrap())
}
fn read_pubkey(d: &[u8], off: usize) -> Pubkey {
    Pubkey::new_from_array(d[off..off + 32].try_into().unwrap())
}

fn write_u8(d: &mut [u8], off: usize, v: u8) {
    d[off] = v;
}
fn write_u16(d: &mut [u8], off: usize, v: u16) {
    d[off..off + 2].copy_from_slice(&v.to_le_bytes());
}
fn write_u32(d: &mut [u8], off: usize, v: u32) {
    d[off..off + 4].copy_from_slice(&v.to_le_bytes());
}
fn write_u64(d: &mut [u8], off: usize, v: u64) {
    d[off..off + 8].copy_from_slice(&v.to_le_bytes());
}
fn write_i64(d: &mut [u8], off: usize, v: i64) {
    d[off..off + 8].copy_from_slice(&v.to_le_bytes());
}
fn write_pubkey(d: &mut [u8], off: usize, v: &Pubkey) {
    d[off..off + 32].copy_from_slice(v.as_ref());
}

/// Sequential reader for instruction data.
struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }
    fn take(&mut self, n: usize) -> VResult<&'a [u8]> {
        let end = self.pos.checked_add(n).ok_or(VerityError::InvalidInstruction)?;
        if end > self.buf.len() {
            return err(VerityError::InvalidInstruction);
        }
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Ok(s)
    }
    fn u8(&mut self) -> VResult<u8> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> VResult<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> VResult<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn i64(&mut self) -> VResult<i64> {
        Ok(i64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn pubkey(&mut self) -> VResult<Pubkey> {
        Ok(Pubkey::new_from_array(self.take(32)?.try_into().unwrap()))
    }
    fn bytes32(&mut self) -> VResult<[u8; 32]> {
        Ok(self.take(32)?.try_into().unwrap())
    }
    fn len_prefixed(&mut self, max: usize) -> VResult<&'a [u8]> {
        let len = self.u8()? as usize;
        if len > max {
            return err(VerityError::InvalidArgument);
        }
        self.take(len)
    }
}

// ---------------------------------------------------------------------------
// Account state
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Market {
    creator: Pubkey,
    resolver: Pubkey,
    arbiter: Pubkey,
    market_id: u64,
    question: Vec<u8>,
    category: Vec<u8>,
    close_ts: i64,
    dispute_secs: i64,
    created_ts: i64,
    yes_pool: u64,
    no_pool: u64,
    bettor_count: u32,
    status: u8,
    proposed_outcome: u8,
    final_outcome: u8,
    proposed_ts: i64,
    evidence_hash: [u8; 32],
    evidence_uri: Vec<u8>,
    bond_amount: u64,
    disputer: Pubkey,
    creator_fee_bps: u16,
    fee_claimed: u8,
    bump: u8,
    vault_bump: u8,
}

impl Market {
    fn unpack(data: &[u8]) -> VResult<Self> {
        if data.len() != MARKET_LEN || &data[mkt::DISC..mkt::DISC + 8] != MARKET_DISCRIMINATOR {
            return err(VerityError::InvalidAccount);
        }
        let qlen = read_u8(data, mkt::QUESTION_LEN) as usize;
        let clen = read_u8(data, mkt::CATEGORY_LEN) as usize;
        let elen = read_u8(data, mkt::EVIDENCE_URI_LEN) as usize;
        if qlen > QUESTION_MAX || clen > CATEGORY_MAX || elen > EVIDENCE_URI_MAX {
            return err(VerityError::InvalidAccount);
        }
        Ok(Self {
            creator: read_pubkey(data, mkt::CREATOR),
            resolver: read_pubkey(data, mkt::RESOLVER),
            arbiter: read_pubkey(data, mkt::ARBITER),
            market_id: read_u64(data, mkt::MARKET_ID),
            question: data[mkt::QUESTION..mkt::QUESTION + qlen].to_vec(),
            category: data[mkt::CATEGORY..mkt::CATEGORY + clen].to_vec(),
            close_ts: read_i64(data, mkt::CLOSE_TS),
            dispute_secs: read_i64(data, mkt::DISPUTE_SECS),
            created_ts: read_i64(data, mkt::CREATED_TS),
            yes_pool: read_u64(data, mkt::YES_POOL),
            no_pool: read_u64(data, mkt::NO_POOL),
            bettor_count: read_u32(data, mkt::BETTOR_COUNT),
            status: read_u8(data, mkt::STATUS),
            proposed_outcome: read_u8(data, mkt::PROPOSED_OUTCOME),
            final_outcome: read_u8(data, mkt::FINAL_OUTCOME),
            proposed_ts: read_i64(data, mkt::PROPOSED_TS),
            evidence_hash: data[mkt::EVIDENCE_HASH..mkt::EVIDENCE_HASH + 32]
                .try_into()
                .unwrap(),
            evidence_uri: data[mkt::EVIDENCE_URI..mkt::EVIDENCE_URI + elen].to_vec(),
            bond_amount: read_u64(data, mkt::BOND_AMOUNT),
            disputer: read_pubkey(data, mkt::DISPUTER),
            creator_fee_bps: read_u16(data, mkt::CREATOR_FEE_BPS),
            fee_claimed: read_u8(data, mkt::FEE_CLAIMED),
            bump: read_u8(data, mkt::BUMP),
            vault_bump: read_u8(data, mkt::VAULT_BUMP),
        })
    }

    fn pack(&self, data: &mut [u8]) {
        for b in data.iter_mut() {
            *b = 0;
        }
        data[mkt::DISC..mkt::DISC + 8].copy_from_slice(MARKET_DISCRIMINATOR);
        write_pubkey(data, mkt::CREATOR, &self.creator);
        write_pubkey(data, mkt::RESOLVER, &self.resolver);
        write_pubkey(data, mkt::ARBITER, &self.arbiter);
        write_u64(data, mkt::MARKET_ID, self.market_id);
        write_u8(data, mkt::QUESTION_LEN, self.question.len() as u8);
        data[mkt::QUESTION..mkt::QUESTION + self.question.len()].copy_from_slice(&self.question);
        write_u8(data, mkt::CATEGORY_LEN, self.category.len() as u8);
        data[mkt::CATEGORY..mkt::CATEGORY + self.category.len()].copy_from_slice(&self.category);
        write_i64(data, mkt::CLOSE_TS, self.close_ts);
        write_i64(data, mkt::DISPUTE_SECS, self.dispute_secs);
        write_i64(data, mkt::CREATED_TS, self.created_ts);
        write_u64(data, mkt::YES_POOL, self.yes_pool);
        write_u64(data, mkt::NO_POOL, self.no_pool);
        write_u32(data, mkt::BETTOR_COUNT, self.bettor_count);
        write_u8(data, mkt::STATUS, self.status);
        write_u8(data, mkt::PROPOSED_OUTCOME, self.proposed_outcome);
        write_u8(data, mkt::FINAL_OUTCOME, self.final_outcome);
        write_i64(data, mkt::PROPOSED_TS, self.proposed_ts);
        data[mkt::EVIDENCE_HASH..mkt::EVIDENCE_HASH + 32].copy_from_slice(&self.evidence_hash);
        write_u8(data, mkt::EVIDENCE_URI_LEN, self.evidence_uri.len() as u8);
        data[mkt::EVIDENCE_URI..mkt::EVIDENCE_URI + self.evidence_uri.len()]
            .copy_from_slice(&self.evidence_uri);
        write_u64(data, mkt::BOND_AMOUNT, self.bond_amount);
        write_pubkey(data, mkt::DISPUTER, &self.disputer);
        write_u16(data, mkt::CREATOR_FEE_BPS, self.creator_fee_bps);
        write_u8(data, mkt::FEE_CLAIMED, self.fee_claimed);
        write_u8(data, mkt::BUMP, self.bump);
        write_u8(data, mkt::VAULT_BUMP, self.vault_bump);
    }

    fn total_pool(&self) -> VResult<u64> {
        self.yes_pool
            .checked_add(self.no_pool)
            .ok_or(VerityError::ArithmeticOverflow.into())
    }

    fn winning_pool(&self) -> u64 {
        if self.final_outcome == SIDE_YES {
            self.yes_pool
        } else {
            self.no_pool
        }
    }

    /// Creator fee in lamports. Zero when the winning pool is empty
    /// (everyone is refunded in that case, so no fee is taken).
    fn fee(&self) -> VResult<u64> {
        if self.winning_pool() == 0 {
            return Ok(0);
        }
        let total = self.total_pool()? as u128;
        let fee = total
            .checked_mul(self.creator_fee_bps as u128)
            .ok_or(VerityError::ArithmeticOverflow)?
            / BPS_DENOMINATOR;
        u64::try_from(fee).map_err(|_| VerityError::ArithmeticOverflow.into())
    }
}

#[derive(Clone)]
struct Position {
    market: Pubkey,
    bettor: Pubkey,
    yes_amount: u64,
    no_amount: u64,
    claimed: u8,
    bump: u8,
}

impl Position {
    fn unpack(data: &[u8]) -> VResult<Self> {
        if data.len() != POSITION_LEN || &data[pos::DISC..pos::DISC + 8] != POSITION_DISCRIMINATOR
        {
            return err(VerityError::InvalidAccount);
        }
        Ok(Self {
            market: read_pubkey(data, pos::MARKET),
            bettor: read_pubkey(data, pos::BETTOR),
            yes_amount: read_u64(data, pos::YES_AMOUNT),
            no_amount: read_u64(data, pos::NO_AMOUNT),
            claimed: read_u8(data, pos::CLAIMED),
            bump: read_u8(data, pos::BUMP),
        })
    }

    fn pack(&self, data: &mut [u8]) {
        for b in data.iter_mut() {
            *b = 0;
        }
        data[pos::DISC..pos::DISC + 8].copy_from_slice(POSITION_DISCRIMINATOR);
        write_pubkey(data, pos::MARKET, &self.market);
        write_pubkey(data, pos::BETTOR, &self.bettor);
        write_u64(data, pos::YES_AMOUNT, self.yes_amount);
        write_u64(data, pos::NO_AMOUNT, self.no_amount);
        write_u8(data, pos::CLAIMED, self.claimed);
        write_u8(data, pos::BUMP, self.bump);
    }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

fn now_ts() -> VResult<i64> {
    Ok(Clock::get()?.unix_timestamp)
}

fn require_signer(acc: &AccountInfo) -> VResult<()> {
    if !acc.is_signer {
        return err(VerityError::Unauthorized);
    }
    Ok(())
}

fn require_writable(acc: &AccountInfo) -> VResult<()> {
    if !acc.is_writable {
        return err(VerityError::InvalidAccount);
    }
    Ok(())
}

fn require_system_program(acc: &AccountInfo) -> VResult<()> {
    if acc.key != &system_program::ID {
        return err(VerityError::InvalidAccount);
    }
    Ok(())
}

fn load_market(program_id: &Pubkey, acc: &AccountInfo) -> VResult<Market> {
    if acc.owner != program_id {
        return err(VerityError::InvalidAccount);
    }
    let data = acc.try_borrow_data()?;
    Market::unpack(&data)
}

fn store_market(acc: &AccountInfo, market: &Market) -> VResult<()> {
    let mut data = acc.try_borrow_mut_data()?;
    market.pack(&mut data);
    Ok(())
}

fn market_pda(program_id: &Pubkey, creator: &Pubkey, market_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[b"market", creator.as_ref(), &market_id.to_le_bytes()],
        program_id,
    )
}

fn vault_pda(program_id: &Pubkey, market: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[b"vault", market.as_ref()], program_id)
}

fn position_pda(program_id: &Pubkey, market: &Pubkey, bettor: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(
        &[b"position", market.as_ref(), bettor.as_ref()],
        program_id,
    )
}

fn verify_vault(program_id: &Pubkey, market_key: &Pubkey, vault: &AccountInfo) -> VResult<u8> {
    let (expected, bump) = vault_pda(program_id, market_key);
    if vault.key != &expected {
        return err(VerityError::InvalidPda);
    }
    require_writable(vault)?;
    Ok(bump)
}

fn transfer<'a>(
    from: &AccountInfo<'a>,
    to: &AccountInfo<'a>,
    amount: u64,
    system_program_acc: &AccountInfo<'a>,
) -> VResult<()> {
    if amount == 0 {
        return Ok(());
    }
    let ix = system_instruction::transfer(from.key, to.key, amount);
    invoke(
        &ix,
        &[from.clone(), to.clone(), system_program_acc.clone()],
    )?;
    Ok(())
}

fn transfer_from_vault<'a>(
    vault: &AccountInfo<'a>,
    to: &AccountInfo<'a>,
    amount: u64,
    market_key: &Pubkey,
    vault_bump: u8,
    system_program_acc: &AccountInfo<'a>,
) -> VResult<()> {
    if amount == 0 {
        return Ok(());
    }
    let ix = system_instruction::transfer(vault.key, to.key, amount);
    invoke_signed(
        &ix,
        &[vault.clone(), to.clone(), system_program_acc.clone()],
        &[&[b"vault", market_key.as_ref(), &[vault_bump]]],
    )?;
    Ok(())
}

fn create_pda_account<'a>(
    payer: &AccountInfo<'a>,
    new_account: &AccountInfo<'a>,
    space: usize,
    owner: &Pubkey,
    seeds: &[&[u8]],
    system_program_acc: &AccountInfo<'a>,
) -> VResult<()> {
    let rent = Rent::get()?;
    let lamports = rent.minimum_balance(space);
    let ix = system_instruction::create_account(
        payer.key,
        new_account.key,
        lamports,
        space as u64,
        owner,
    );
    invoke_signed(
        &ix,
        &[
            payer.clone(),
            new_account.clone(),
            system_program_acc.clone(),
        ],
        &[seeds],
    )?;
    Ok(())
}

fn close_position(position: &AccountInfo, bettor: &AccountInfo) -> VResult<()> {
    {
        let mut data = position.try_borrow_mut_data()?;
        for b in data.iter_mut() {
            *b = 0;
        }
    }
    let pos_lamports = position.lamports();
    let bettor_lamports = bettor
        .lamports()
        .checked_add(pos_lamports)
        .ok_or(VerityError::ArithmeticOverflow)?;
    **bettor.try_borrow_mut_lamports()? = bettor_lamports;
    **position.try_borrow_mut_lamports()? = 0;
    position.assign(&system_program::ID);
    position.resize(0)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    let (&tag, rest) = instruction_data
        .split_first()
        .ok_or(VerityError::InvalidInstruction)?;
    match tag {
        0 => create_market(program_id, accounts, rest),
        1 => place_bet(program_id, accounts, rest),
        2 => propose_resolution(program_id, accounts, rest),
        3 => dispute_resolution(program_id, accounts),
        4 => finalize_resolution(program_id, accounts),
        5 => arbitrate_resolution(program_id, accounts, rest),
        6 => claim(program_id, accounts),
        7 => claim_fee(program_id, accounts),
        8 => cancel_market(program_id, accounts),
        _ => err(VerityError::InvalidInstruction),
    }
}

// ---------------------------------------------------------------------------
// 0 CreateMarket
// ---------------------------------------------------------------------------

fn create_market(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let creator = next_account_info(it)?;
    let market_acc = next_account_info(it)?;
    let vault_acc = next_account_info(it)?;
    let system_acc = next_account_info(it)?;

    require_signer(creator)?;
    require_writable(creator)?;
    require_writable(market_acc)?;
    require_writable(vault_acc)?;
    require_system_program(system_acc)?;

    let mut r = Reader::new(data);
    let market_id = r.u64()?;
    let close_ts = r.i64()?;
    let dispute_secs = r.i64()?;
    let creator_fee_bps = r.u16()?;
    let bond_amount = r.u64()?;
    let resolver = r.pubkey()?;
    let arbiter = r.pubkey()?;
    let question = r.len_prefixed(QUESTION_MAX)?.to_vec();
    let category = r.len_prefixed(CATEGORY_MAX)?.to_vec();

    let now = now_ts()?;
    if close_ts <= now {
        return err(VerityError::InvalidArgument);
    }
    if dispute_secs < MIN_DISPUTE_SECS {
        return err(VerityError::InvalidArgument);
    }
    if creator_fee_bps > MAX_CREATOR_FEE_BPS {
        return err(VerityError::InvalidArgument);
    }
    if question.is_empty() || question.len() > QUESTION_MAX {
        return err(VerityError::InvalidArgument);
    }
    if bond_amount == 0 {
        return err(VerityError::ZeroAmount);
    }
    if resolver == Pubkey::default() || arbiter == Pubkey::default() {
        return err(VerityError::InvalidArgument);
    }

    let (expected_market, bump) = market_pda(program_id, creator.key, market_id);
    if market_acc.key != &expected_market {
        return err(VerityError::InvalidPda);
    }
    let vault_bump = verify_vault(program_id, market_acc.key, vault_acc)?;

    if market_acc.data_len() != 0 || market_acc.lamports() != 0 {
        return err(VerityError::MarketAlreadyExists);
    }

    // Creator pays market rent, then posts the resolver bond into the vault.
    create_pda_account(
        creator,
        market_acc,
        MARKET_LEN,
        program_id,
        &[
            b"market",
            creator.key.as_ref(),
            &market_id.to_le_bytes(),
            &[bump],
        ],
        system_acc,
    )?;
    transfer(creator, vault_acc, bond_amount, system_acc)?;

    let market = Market {
        creator: *creator.key,
        resolver,
        arbiter,
        market_id,
        question,
        category,
        close_ts,
        dispute_secs,
        created_ts: now,
        yes_pool: 0,
        no_pool: 0,
        bettor_count: 0,
        status: STATUS_OPEN,
        proposed_outcome: OUTCOME_NONE,
        final_outcome: OUTCOME_NONE,
        proposed_ts: 0,
        evidence_hash: [0u8; 32],
        evidence_uri: Vec::new(),
        bond_amount,
        disputer: Pubkey::default(),
        creator_fee_bps,
        fee_claimed: 0,
        bump,
        vault_bump,
    };
    store_market(market_acc, &market)?;

    msg!(
        "VERITY CreateMarket market={} creator={} resolver={} arbiter={} market_id={} close_ts={} dispute_secs={} bond={} fee_bps={}",
        market_acc.key,
        creator.key,
        resolver,
        arbiter,
        market_id,
        close_ts,
        dispute_secs,
        bond_amount,
        creator_fee_bps
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 1 PlaceBet
// ---------------------------------------------------------------------------

fn place_bet(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let bettor = next_account_info(it)?;
    let market_acc = next_account_info(it)?;
    let vault_acc = next_account_info(it)?;
    let position_acc = next_account_info(it)?;
    let system_acc = next_account_info(it)?;

    require_signer(bettor)?;
    require_writable(bettor)?;
    require_writable(market_acc)?;
    require_writable(position_acc)?;
    require_system_program(system_acc)?;

    let mut r = Reader::new(data);
    let side = r.u8()?;
    let amount = r.u64()?;
    if side != SIDE_NO && side != SIDE_YES {
        return err(VerityError::InvalidArgument);
    }
    if amount == 0 {
        return err(VerityError::ZeroAmount);
    }

    let mut market = load_market(program_id, market_acc)?;
    if market.status != STATUS_OPEN {
        return err(VerityError::InvalidStatus);
    }
    let now = now_ts()?;
    if now >= market.close_ts {
        return err(VerityError::BettingClosed);
    }
    verify_vault(program_id, market_acc.key, vault_acc)?;

    let (expected_position, pos_bump) = position_pda(program_id, market_acc.key, bettor.key);
    if position_acc.key != &expected_position {
        return err(VerityError::InvalidPda);
    }

    let mut position;
    if position_acc.data_len() == 0 {
        // First bet from this wallet: bettor pays position rent.
        create_pda_account(
            bettor,
            position_acc,
            POSITION_LEN,
            program_id,
            &[
                b"position",
                market_acc.key.as_ref(),
                bettor.key.as_ref(),
                &[pos_bump],
            ],
            system_acc,
        )?;
        position = Position {
            market: *market_acc.key,
            bettor: *bettor.key,
            yes_amount: 0,
            no_amount: 0,
            claimed: 0,
            bump: pos_bump,
        };
        market.bettor_count = market
            .bettor_count
            .checked_add(1)
            .ok_or(VerityError::ArithmeticOverflow)?;
    } else {
        if position_acc.owner != program_id {
            return err(VerityError::InvalidAccount);
        }
        let pdata = position_acc.try_borrow_data()?;
        position = Position::unpack(&pdata)?;
        drop(pdata);
        if position.market != *market_acc.key || position.bettor != *bettor.key {
            return err(VerityError::InvalidAccount);
        }
        if position.claimed != 0 {
            return err(VerityError::AlreadyClaimed);
        }
    }

    transfer(bettor, vault_acc, amount, system_acc)?;

    if side == SIDE_YES {
        market.yes_pool = market
            .yes_pool
            .checked_add(amount)
            .ok_or(VerityError::ArithmeticOverflow)?;
        position.yes_amount = position
            .yes_amount
            .checked_add(amount)
            .ok_or(VerityError::ArithmeticOverflow)?;
    } else {
        market.no_pool = market
            .no_pool
            .checked_add(amount)
            .ok_or(VerityError::ArithmeticOverflow)?;
        position.no_amount = position
            .no_amount
            .checked_add(amount)
            .ok_or(VerityError::ArithmeticOverflow)?;
    }

    store_market(market_acc, &market)?;
    {
        let mut pdata = position_acc.try_borrow_mut_data()?;
        position.pack(&mut pdata);
    }

    msg!(
        "VERITY PlaceBet market={} bettor={} side={} amount={} yes_pool={} no_pool={}",
        market_acc.key,
        bettor.key,
        side,
        amount,
        market.yes_pool,
        market.no_pool
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 2 ProposeResolution
// ---------------------------------------------------------------------------

fn propose_resolution(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let resolver_acc = next_account_info(it)?;
    let market_acc = next_account_info(it)?;

    require_signer(resolver_acc)?;
    require_writable(market_acc)?;

    let mut r = Reader::new(data);
    let outcome = r.u8()?;
    let evidence_hash = r.bytes32()?;
    let evidence_uri = r.len_prefixed(EVIDENCE_URI_MAX)?.to_vec();
    if outcome != SIDE_NO && outcome != SIDE_YES {
        return err(VerityError::InvalidArgument);
    }

    let mut market = load_market(program_id, market_acc)?;
    if resolver_acc.key != &market.resolver {
        return err(VerityError::Unauthorized);
    }
    if market.status != STATUS_OPEN {
        return err(VerityError::InvalidStatus);
    }
    let now = now_ts()?;
    if now < market.close_ts {
        return err(VerityError::TooEarly);
    }

    market.proposed_outcome = outcome;
    market.evidence_hash = evidence_hash;
    market.evidence_uri = evidence_uri;
    market.proposed_ts = now;
    market.status = STATUS_PROPOSED;
    store_market(market_acc, &market)?;

    msg!(
        "VERITY ProposeResolution market={} resolver={} outcome={} proposed_ts={}",
        market_acc.key,
        resolver_acc.key,
        outcome,
        now
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 3 DisputeResolution
// ---------------------------------------------------------------------------

fn dispute_resolution(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let disputer_acc = next_account_info(it)?;
    let market_acc = next_account_info(it)?;
    let vault_acc = next_account_info(it)?;
    let system_acc = next_account_info(it)?;

    require_signer(disputer_acc)?;
    require_writable(disputer_acc)?;
    require_writable(market_acc)?;
    require_system_program(system_acc)?;

    let mut market = load_market(program_id, market_acc)?;
    if market.status != STATUS_PROPOSED {
        return err(VerityError::InvalidStatus);
    }
    let now = now_ts()?;
    let dispute_end = market
        .proposed_ts
        .checked_add(market.dispute_secs)
        .ok_or(VerityError::ArithmeticOverflow)?;
    if now >= dispute_end {
        return err(VerityError::DisputeWindowExpired);
    }
    if disputer_acc.key == &market.resolver {
        return err(VerityError::Unauthorized);
    }
    verify_vault(program_id, market_acc.key, vault_acc)?;

    // Disputer matches the resolver bond.
    transfer(disputer_acc, vault_acc, market.bond_amount, system_acc)?;

    market.disputer = *disputer_acc.key;
    market.status = STATUS_DISPUTED;
    store_market(market_acc, &market)?;

    msg!(
        "VERITY DisputeResolution market={} disputer={} bond={}",
        market_acc.key,
        disputer_acc.key,
        market.bond_amount
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 4 FinalizeResolution
// ---------------------------------------------------------------------------

fn finalize_resolution(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let payer = next_account_info(it)?;
    let market_acc = next_account_info(it)?;
    let vault_acc = next_account_info(it)?;
    let resolver_acc = next_account_info(it)?;
    let system_acc = next_account_info(it)?;

    require_signer(payer)?;
    require_writable(market_acc)?;
    require_writable(resolver_acc)?;
    require_system_program(system_acc)?;

    let mut market = load_market(program_id, market_acc)?;
    if market.status != STATUS_PROPOSED {
        return err(VerityError::InvalidStatus);
    }
    let now = now_ts()?;
    let dispute_end = market
        .proposed_ts
        .checked_add(market.dispute_secs)
        .ok_or(VerityError::ArithmeticOverflow)?;
    if now < dispute_end {
        return err(VerityError::DisputeWindowOpen);
    }
    if resolver_acc.key != &market.resolver {
        return err(VerityError::InvalidAccount);
    }
    let vault_bump = verify_vault(program_id, market_acc.key, vault_acc)?;

    market.final_outcome = market.proposed_outcome;
    market.status = STATUS_RESOLVED;
    store_market(market_acc, &market)?;

    // Undisputed proposal stands: resolver bond is returned.
    transfer_from_vault(
        vault_acc,
        resolver_acc,
        market.bond_amount,
        market_acc.key,
        vault_bump,
        system_acc,
    )?;

    msg!(
        "VERITY FinalizeResolution market={} final_outcome={} bond_returned={}",
        market_acc.key,
        market.final_outcome,
        market.bond_amount
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 5 ArbitrateResolution
// ---------------------------------------------------------------------------

fn arbitrate_resolution(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let it = &mut accounts.iter();
    let arbiter_acc = next_account_info(it)?;
    let market_acc = next_account_info(it)?;
    let vault_acc = next_account_info(it)?;
    let resolver_acc = next_account_info(it)?;
    let disputer_acc = next_account_info(it)?;
    let system_acc = next_account_info(it)?;

    require_signer(arbiter_acc)?;
    require_writable(market_acc)?;
    require_writable(resolver_acc)?;
    require_writable(disputer_acc)?;
    require_system_program(system_acc)?;

    let mut r = Reader::new(data);
    let outcome = r.u8()?;
    if outcome != SIDE_NO && outcome != SIDE_YES {
        return err(VerityError::InvalidArgument);
    }

    let mut market = load_market(program_id, market_acc)?;
    if arbiter_acc.key != &market.arbiter {
        return err(VerityError::Unauthorized);
    }
    if market.status != STATUS_DISPUTED {
        return err(VerityError::InvalidStatus);
    }
    if resolver_acc.key != &market.resolver || disputer_acc.key != &market.disputer {
        return err(VerityError::InvalidAccount);
    }
    let vault_bump = verify_vault(program_id, market_acc.key, vault_acc)?;

    market.final_outcome = outcome;
    market.status = STATUS_RESOLVED;
    store_market(market_acc, &market)?;

    // Winner of the dispute takes both bonds.
    let total_bonds = market
        .bond_amount
        .checked_mul(2)
        .ok_or(VerityError::ArithmeticOverflow)?;
    let (winner, winner_name) = if outcome == market.proposed_outcome {
        (resolver_acc, "resolver")
    } else {
        (disputer_acc, "disputer")
    };
    transfer_from_vault(
        vault_acc,
        winner,
        total_bonds,
        market_acc.key,
        vault_bump,
        system_acc,
    )?;

    msg!(
        "VERITY ArbitrateResolution market={} final_outcome={} bond_winner={} bonds_paid={}",
        market_acc.key,
        outcome,
        winner_name,
        total_bonds
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 6 Claim
// ---------------------------------------------------------------------------

fn claim(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let bettor = next_account_info(it)?;
    let market_acc = next_account_info(it)?;
    let vault_acc = next_account_info(it)?;
    let position_acc = next_account_info(it)?;
    let system_acc = next_account_info(it)?;

    require_signer(bettor)?;
    require_writable(bettor)?;
    require_writable(market_acc)?;
    require_writable(position_acc)?;
    require_system_program(system_acc)?;

    let market = load_market(program_id, market_acc)?;
    if market.status != STATUS_RESOLVED && market.status != STATUS_CANCELLED {
        return err(VerityError::InvalidStatus);
    }
    let vault_bump = verify_vault(program_id, market_acc.key, vault_acc)?;

    let (expected_position, _) = position_pda(program_id, market_acc.key, bettor.key);
    if position_acc.key != &expected_position {
        return err(VerityError::InvalidPda);
    }
    // A claimed position is closed, so a second claim lands here and fails.
    if position_acc.owner != program_id || position_acc.data_len() != POSITION_LEN {
        return err(VerityError::InvalidAccount);
    }
    let position = {
        let pdata = position_acc.try_borrow_data()?;
        Position::unpack(&pdata)?
    };
    if position.market != *market_acc.key || position.bettor != *bettor.key {
        return err(VerityError::InvalidAccount);
    }
    if position.claimed != 0 {
        return err(VerityError::AlreadyClaimed);
    }

    let stake = position
        .yes_amount
        .checked_add(position.no_amount)
        .ok_or(VerityError::ArithmeticOverflow)?;

    let payout: u64 = if market.status == STATUS_CANCELLED {
        stake
    } else {
        let winning_pool = market.winning_pool();
        if winning_pool == 0 {
            // Nobody backed the winning side: full refund, no fee.
            stake
        } else {
            let win_amount = if market.final_outcome == SIDE_YES {
                position.yes_amount
            } else {
                position.no_amount
            };
            if win_amount == 0 {
                0
            } else {
                let total = market.total_pool()? as u128;
                let fee = market.fee()? as u128;
                let distributable = total
                    .checked_sub(fee)
                    .ok_or(VerityError::ArithmeticOverflow)?;
                let payout = (win_amount as u128)
                    .checked_mul(distributable)
                    .ok_or(VerityError::ArithmeticOverflow)?
                    / (winning_pool as u128);
                u64::try_from(payout).map_err(|_| VerityError::ArithmeticOverflow)?
            }
        }
    };

    transfer_from_vault(
        vault_acc,
        bettor,
        payout,
        market_acc.key,
        vault_bump,
        system_acc,
    )?;

    // Close the position: rent returns to the bettor, second claim fails.
    close_position(position_acc, bettor)?;

    msg!(
        "VERITY Claim market={} bettor={} payout={} stake={}",
        market_acc.key,
        bettor.key,
        payout,
        stake
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 7 ClaimFee
// ---------------------------------------------------------------------------

fn claim_fee(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let creator = next_account_info(it)?;
    let market_acc = next_account_info(it)?;
    let vault_acc = next_account_info(it)?;
    let system_acc = next_account_info(it)?;

    require_signer(creator)?;
    require_writable(creator)?;
    require_writable(market_acc)?;
    require_system_program(system_acc)?;

    let mut market = load_market(program_id, market_acc)?;
    if creator.key != &market.creator {
        return err(VerityError::Unauthorized);
    }
    if market.status != STATUS_RESOLVED {
        return err(VerityError::InvalidStatus);
    }
    if market.fee_claimed != 0 {
        return err(VerityError::FeeAlreadyClaimed);
    }
    let vault_bump = verify_vault(program_id, market_acc.key, vault_acc)?;

    let fee = market.fee()?;
    market.fee_claimed = 1;
    store_market(market_acc, &market)?;

    transfer_from_vault(
        vault_acc,
        creator,
        fee,
        market_acc.key,
        vault_bump,
        system_acc,
    )?;

    msg!(
        "VERITY ClaimFee market={} creator={} fee={}",
        market_acc.key,
        creator.key,
        fee
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// 8 CancelMarket
// ---------------------------------------------------------------------------

fn cancel_market(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let creator = next_account_info(it)?;
    let market_acc = next_account_info(it)?;
    let vault_acc = next_account_info(it)?;
    let system_acc = next_account_info(it)?;

    require_signer(creator)?;
    require_writable(creator)?;
    require_writable(market_acc)?;
    require_system_program(system_acc)?;

    let mut market = load_market(program_id, market_acc)?;
    if creator.key != &market.creator {
        return err(VerityError::Unauthorized);
    }
    if market.status != STATUS_OPEN {
        return err(VerityError::InvalidStatus);
    }
    let now = now_ts()?;
    if now >= market.close_ts {
        return err(VerityError::InvalidStatus);
    }
    let vault_bump = verify_vault(program_id, market_acc.key, vault_acc)?;

    market.status = STATUS_CANCELLED;
    store_market(market_acc, &market)?;

    // Creator bond returned; bettors reclaim stakes via Claim.
    transfer_from_vault(
        vault_acc,
        creator,
        market.bond_amount,
        market_acc.key,
        vault_bump,
        system_acc,
    )?;

    msg!(
        "VERITY CancelMarket market={} creator={} bond_returned={}",
        market_acc.key,
        creator.key,
        market.bond_amount
    );
    Ok(())
}
