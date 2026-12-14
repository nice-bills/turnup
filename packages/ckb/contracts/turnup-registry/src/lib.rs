#![cfg_attr(not(test), no_std)]

//! Pure on-chain validation logic for the Turnup Registry CKB Type Script.
//!
//! All cell data schemas are fixed-size little-endian binary layouts:
//!
//! Event Commitment Cell (128 bytes, kind = 0x01):
//!   [0..4]     magic b"TNUP"
//!   [4]        version 1u8
//!   [5]        kind 1u8
//!   [6]        status (0 = Open, 1 = Settled)
//!   [7]        split_mode (0 = attendee_pool, 1 = venue_recovery, 2 = sponsor_boosted)
//!   [8..12]    capacity u32 LE
//!   [12..20]   stake_shannons u64 LE
//!   [20..28]   checkin_cutoff_ms u64 LE
//!   [28..60]   event_id_hash [u8; 32]
//!   [60..92]   host_pubkey_hash [u8; 32]
//!   [92..124]  attendance_merkle_root [u8; 32]
//!   [124..126] checked_in_count u16 LE
//!   [126..128] no_show_count u16 LE
//!
//! Portable Show-Up Score Reputation Cell (80 bytes, kind = 0x02):
//!   [0..4]     magic b"TNUP"
//!   [4]        version 1u8
//!   [5]        kind 2u8
//!   [6..8]     reliability_score_bps u16 LE (0..=10000)
//!   [8..40]    attendee_pubkey_hash [u8; 32]
//!   [40..44]   attended_count u32 LE
//!   [44..48]   no_show_count u32 LE
//!   [48..80]   last_event_id_hash [u8; 32]

pub const MAGIC: [u8; 4] = *b"TNUP";
pub const VERSION: u8 = 1;
pub const KIND_EVENT: u8 = 1;
pub const KIND_REPUTATION: u8 = 2;

pub const EVENT_CELL_SIZE: usize = 128;
pub const REPUTATION_CELL_SIZE: usize = 80;

pub const STATUS_OPEN: u8 = 0;
pub const STATUS_SETTLED: u8 = 1;

pub const SPLIT_ATTENDEE_POOL: u8 = 0;
pub const SPLIT_VENUE_RECOVERY: u8 = 1;
pub const SPLIT_SPONSOR_BOOSTED: u8 = 2;

pub const MAX_RELIABILITY_BPS: u16 = 10_000;

#[repr(i8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValidationError {
    InvalidLength = 1,
    InvalidMagic = 2,
    InvalidVersion = 3,
    InvalidKind = 4,
    InvalidStatus = 5,
    InvalidSplitMode = 6,
    InvalidScore = 7,
    ZeroCapacity = 8,
    NonZeroMerkleRootOnCreate = 9,
    ZeroMerkleRootOnSettle = 10,
    InvalidStatusTransition = 11,
    ImmutableFieldChanged = 12,
    AttendeeHashChanged = 13,
    MonotonicityViolation = 14,
    MissingOutputs = 15,
    MissingInputs = 16,
    KindMismatch = 17,
    InputOutputCountMismatch = 18,
    InvalidCreationCount = 19,
    InvalidTransitionCount = 20,
    AttendanceExceedsCapacity = 21,
    InvalidScriptArgs = 22,
    UnauthorizedIssuer = 23,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CellKind {
    Event,
    Reputation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EventCell<'a> {
    pub status: u8,
    pub split_mode: u8,
    pub capacity: u32,
    pub stake_shannons: u64,
    pub checkin_cutoff_ms: u64,
    pub event_id_hash: &'a [u8; 32],
    pub host_pubkey_hash: &'a [u8; 32],
    pub attendance_merkle_root: &'a [u8; 32],
    pub checked_in_count: u16,
    pub no_show_count: u16,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReputationCell<'a> {
    pub reliability_score_bps: u16,
    pub attendee_pubkey_hash: &'a [u8; 32],
    pub attended_count: u32,
    pub no_show_count: u32,
    pub last_event_id_hash: &'a [u8; 32],
}

pub fn all_zero(bytes: &[u8]) -> bool {
    bytes.iter().all(|b| *b == 0)
}

/// Validate common header (magic, version, kind) and exact cell data length.
/// Returns which schema the cell claims to be.
pub fn validate_cell_header(data: &[u8]) -> Result<CellKind, ValidationError> {
    if data.len() < 6 {
        return Err(ValidationError::InvalidLength);
    }
    if data[0..4] != MAGIC {
        return Err(ValidationError::InvalidMagic);
    }
    if data[4] != VERSION {
        return Err(ValidationError::InvalidVersion);
    }
    match data[5] {
        KIND_EVENT => {
            if data.len() != EVENT_CELL_SIZE {
                return Err(ValidationError::InvalidLength);
            }
            Ok(CellKind::Event)
        }
        KIND_REPUTATION => {
            if data.len() != REPUTATION_CELL_SIZE {
                return Err(ValidationError::InvalidLength);
            }
            Ok(CellKind::Reputation)
        }
        _ => Err(ValidationError::InvalidKind),
    }
}

pub fn parse_event(data: &[u8]) -> Result<EventCell<'_>, ValidationError> {
    if data.len() != EVENT_CELL_SIZE {
        return Err(ValidationError::InvalidLength);
    }
    if data[0..4] != MAGIC {
        return Err(ValidationError::InvalidMagic);
    }
    if data[4] != VERSION {
        return Err(ValidationError::InvalidVersion);
    }
    if data[5] != KIND_EVENT {
        return Err(ValidationError::InvalidKind);
    }
    let status = data[6];
    if status != STATUS_OPEN && status != STATUS_SETTLED {
        return Err(ValidationError::InvalidStatus);
    }
    let split_mode = data[7];
    if split_mode > SPLIT_SPONSOR_BOOSTED {
        return Err(ValidationError::InvalidSplitMode);
    }
    let capacity = u32::from_le_bytes([data[8], data[9], data[10], data[11]]);
    let stake_shannons = u64::from_le_bytes([
        data[12], data[13], data[14], data[15], data[16], data[17], data[18], data[19],
    ]);
    let checkin_cutoff_ms = u64::from_le_bytes([
        data[20], data[21], data[22], data[23], data[24], data[25], data[26], data[27],
    ]);
    let event_id_hash: &[u8; 32] = data[28..60].try_into().unwrap();
    let host_pubkey_hash: &[u8; 32] = data[60..92].try_into().unwrap();
    let attendance_merkle_root: &[u8; 32] = data[92..124].try_into().unwrap();
    let checked_in_count = u16::from_le_bytes([data[124], data[125]]);
    let no_show_count = u16::from_le_bytes([data[126], data[127]]);
    Ok(EventCell {
        status,
        split_mode,
        capacity,
        stake_shannons,
        checkin_cutoff_ms,
        event_id_hash,
        host_pubkey_hash,
        attendance_merkle_root,
        checked_in_count,
        no_show_count,
    })
}

pub fn parse_reputation(data: &[u8]) -> Result<ReputationCell<'_>, ValidationError> {
    if data.len() != REPUTATION_CELL_SIZE {
        return Err(ValidationError::InvalidLength);
    }
    if data[0..4] != MAGIC {
        return Err(ValidationError::InvalidMagic);
    }
    if data[4] != VERSION {
        return Err(ValidationError::InvalidVersion);
    }
    if data[5] != KIND_REPUTATION {
        return Err(ValidationError::InvalidKind);
    }
    let reliability_score_bps = u16::from_le_bytes([data[6], data[7]]);
    if reliability_score_bps > MAX_RELIABILITY_BPS {
        return Err(ValidationError::InvalidScore);
    }
    let attendee_pubkey_hash: &[u8; 32] = data[8..40].try_into().unwrap();
    let attended_count = u32::from_le_bytes([data[40], data[41], data[42], data[43]]);
    let no_show_count = u32::from_le_bytes([data[44], data[45], data[46], data[47]]);
    let last_event_id_hash: &[u8; 32] = data[48..80].try_into().unwrap();
    Ok(ReputationCell {
        reliability_score_bps,
        attendee_pubkey_hash,
        attended_count,
        no_show_count,
        last_event_id_hash,
    })
}

/// Validate a single output cell's structural schema (used for every output).
pub fn validate_cell_data(data: &[u8]) -> Result<CellKind, ValidationError> {
    let kind = validate_cell_header(data)?;
    match kind {
        CellKind::Event => {
            parse_event(data)?;
        }
        CellKind::Reputation => {
            parse_reputation(data)?;
        }
    }
    Ok(kind)
}

fn validate_event_creation(new: &EventCell<'_>) -> Result<(), ValidationError> {
    if new.status != STATUS_OPEN {
        return Err(ValidationError::InvalidStatusTransition);
    }
    if !all_zero(new.attendance_merkle_root) {
        return Err(ValidationError::NonZeroMerkleRootOnCreate);
    }
    if new.capacity == 0 {
        return Err(ValidationError::ZeroCapacity);
    }
    Ok(())
}

fn validate_event_finalization(
    old: &EventCell<'_>,
    new: &EventCell<'_>,
) -> Result<(), ValidationError> {
    if old.status != STATUS_OPEN || new.status != STATUS_SETTLED {
        return Err(ValidationError::InvalidStatusTransition);
    }
    if old.split_mode != new.split_mode
        || old.capacity != new.capacity
        || old.stake_shannons != new.stake_shannons
        || old.checkin_cutoff_ms != new.checkin_cutoff_ms
        || old.event_id_hash != new.event_id_hash
        || old.host_pubkey_hash != new.host_pubkey_hash
    {
        return Err(ValidationError::ImmutableFieldChanged);
    }
    if all_zero(new.attendance_merkle_root) {
        return Err(ValidationError::ZeroMerkleRootOnSettle);
    }
    if (new.checked_in_count as u32) + (new.no_show_count as u32) > new.capacity {
        return Err(ValidationError::AttendanceExceedsCapacity);
    }
    Ok(())
}

fn validate_reputation_creation(new: &ReputationCell<'_>) -> Result<(), ValidationError> {
    if new.reliability_score_bps > MAX_RELIABILITY_BPS {
        return Err(ValidationError::InvalidScore);
    }
    Ok(())
}

fn validate_reputation_update(
    old: &ReputationCell<'_>,
    new: &ReputationCell<'_>,
) -> Result<(), ValidationError> {
    if old.attendee_pubkey_hash != new.attendee_pubkey_hash {
        return Err(ValidationError::AttendeeHashChanged);
    }
    if new.attended_count < old.attended_count || new.no_show_count < old.no_show_count {
        return Err(ValidationError::MonotonicityViolation);
    }
    if new.reliability_score_bps > MAX_RELIABILITY_BPS {
        return Err(ValidationError::InvalidScore);
    }
    Ok(())
}

/// Full on-chain group validation mirroring the CKB Type Script rules.
///
/// The runtime collects every `Source::GroupInput` cell data and every
/// `Source::GroupOutput` cell data, then calls this function.
pub fn validate_group(inputs: &[&[u8]], outputs: &[&[u8]]) -> Result<(), ValidationError> {
    if outputs.is_empty() {
        // If there are no outputs in the group, verify inputs are at least valid
        // (burning a registry cell is not a valid registry operation).
        return Err(ValidationError::MissingOutputs);
    }

    // Inputs (if any) must also be well-formed registry cells.
    let mut input_kinds_buf = [CellKind::Event; 32];
    if inputs.len() > input_kinds_buf.len() || outputs.len() > 32 {
        return Err(ValidationError::InvalidTransitionCount);
    }
    let input_count = inputs.len();
    for (i, input) in inputs.iter().enumerate() {
        input_kinds_buf[i] = validate_cell_data(input)?;
    }

    // Every output cell must be a valid TNUP cell.
    let mut output_kinds_buf = [CellKind::Event; 32];
    for (i, output) in outputs.iter().enumerate() {
        output_kinds_buf[i] = validate_cell_data(output)?;
    }
    let output_count = outputs.len();

    if input_count == 0 {
        // Creation: 0 GroupInput -> exactly 1 GroupOutput.
        if output_count != 1 {
            return Err(ValidationError::InvalidCreationCount);
        }
        match output_kinds_buf[0] {
            CellKind::Event => {
                let new = parse_event(outputs[0])?;
                validate_event_creation(&new)?;
            }
            CellKind::Reputation => {
                let new = parse_reputation(outputs[0])?;
                validate_reputation_creation(&new)?;
            }
        }
        return Ok(());
    }

    // Transitions must be 1 GroupInput -> 1 GroupOutput of the same kind.
    if input_count != 1 || output_count != 1 {
        return Err(ValidationError::InvalidTransitionCount);
    }
    if input_kinds_buf[0] != output_kinds_buf[0] {
        return Err(ValidationError::KindMismatch);
    }
    match input_kinds_buf[0] {
        CellKind::Event => {
            let old = parse_event(inputs[0])?;
            let new = parse_event(outputs[0])?;
            validate_event_finalization(&old, &new)?;
        }
        CellKind::Reputation => {
            let old = parse_reputation(inputs[0])?;
            let new = parse_reputation(outputs[0])?;
            validate_reputation_update(&old, &new)?;
        }
    }
    Ok(())
}

/// Validate the type script's own args against the cells in its group and the
/// transaction inputs' lock hashes.
///
/// `script_args` layouts:
///   - empty: legacy / unauthenticated mode (only requires a non-empty output group)
///   - 33 bytes: `[kind u8, id_hash [u8; 32]]` (permissionless mode)
///   - 65 bytes: `[kind u8, id_hash [u8; 32], issuer_lock_hash [u8; 32]]`
///     (issuer-authorized mode; at least one transaction input must be locked by
///     `issuer_lock_hash`)
///
/// When `script_args` is 65 bytes and an input locked by the issuer is present,
/// a clean burn/reclaim (`1 GroupInput -> 0 GroupOutput`) is permitted.
pub fn validate_script_args(
    script_args: &[u8],
    outputs: &[&[u8]],
    inputs: &[&[u8]],
    input_lock_hashes: &[[u8; 32]],
) -> Result<(), ValidationError> {
    if script_args.is_empty() {
        if outputs.is_empty() {
            return Err(ValidationError::MissingOutputs);
        }
        return Ok(());
    }
    if script_args.len() != 33 && script_args.len() != 65 {
        return Err(ValidationError::InvalidScriptArgs);
    }

    let kind = script_args[0];
    if kind != KIND_EVENT && kind != KIND_REPUTATION {
        return Err(ValidationError::InvalidScriptArgs);
    }
    let id_hash: &[u8; 32] = script_args[1..33].try_into().unwrap();

    for cell in inputs.iter().chain(outputs.iter()) {
        let data_kind = validate_cell_data(cell)?;
        match kind {
            KIND_EVENT => {
                if data_kind != CellKind::Event {
                    return Err(ValidationError::InvalidScriptArgs);
                }
                let ev = parse_event(cell)?;
                if ev.event_id_hash != id_hash {
                    return Err(ValidationError::InvalidScriptArgs);
                }
            }
            KIND_REPUTATION => {
                if data_kind != CellKind::Reputation {
                    return Err(ValidationError::InvalidScriptArgs);
                }
                let rep = parse_reputation(cell)?;
                if rep.attendee_pubkey_hash != id_hash {
                    return Err(ValidationError::InvalidScriptArgs);
                }
            }
            _ => return Err(ValidationError::InvalidScriptArgs),
        }
    }

    if outputs.is_empty() {
        // Clean burn/reclaim is only allowed for 1 GroupInput -> 0 GroupOutput
        // with 65-byte args whose issuer lock hash signed a transaction input.
        if inputs.len() == 1 && script_args.len() == 65 {
            let issuer_lock_hash: &[u8; 32] = script_args[33..65].try_into().unwrap();
            if input_lock_hashes
                .iter()
                .any(|lock| lock.as_slice() == issuer_lock_hash.as_slice())
            {
                return Ok(());
            }
        }
        return Err(ValidationError::MissingOutputs);
    }

    if script_args.len() == 65 {
        let issuer_lock_hash: &[u8; 32] = script_args[33..65].try_into().unwrap();
        let issuer_authorized = input_lock_hashes
            .iter()
            .any(|lock| lock.as_slice() == issuer_lock_hash.as_slice());
        if !issuer_authorized {
            return Err(ValidationError::UnauthorizedIssuer);
        }
    }

    Ok(())
}

/// Full transaction-level validation combining script args checks and the
/// registry state-transition rules (including issuer-authorized burn/reclaim).
pub fn validate_transaction(
    script_args: &[u8],
    inputs: &[&[u8]],
    outputs: &[&[u8]],
    input_lock_hashes: &[[u8; 32]],
) -> Result<(), ValidationError> {
    validate_script_args(script_args, outputs, inputs, input_lock_hashes)?;
    if outputs.is_empty() {
        // Only reachable for an authorized 65-byte-args burn/reclaim.
        return Ok(());
    }
    validate_group(inputs, outputs)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_event(status: u8, merkle_byte: u8, capacity: u32) -> [u8; EVENT_CELL_SIZE] {
        let mut d = [0u8; EVENT_CELL_SIZE];
        d[0..4].copy_from_slice(b"TNUP");
        d[4] = VERSION;
        d[5] = KIND_EVENT;
        d[6] = status;
        d[7] = SPLIT_ATTENDEE_POOL;
        d[8..12].copy_from_slice(&capacity.to_le_bytes());
        d[12..20].copy_from_slice(&10_000_000_000u64.to_le_bytes());
        d[20..28].copy_from_slice(&1_800_000_000_000u64.to_le_bytes());
        for i in 0..32 {
            d[28 + i] = i as u8 + 1; // event id hash
            d[60 + i] = i as u8 + 2; // host pubkey hash
            d[92 + i] = merkle_byte;
        }
        d[124..126].copy_from_slice(&0u16.to_le_bytes());
        d[126..128].copy_from_slice(&0u16.to_le_bytes());
        d
    }

    fn build_rep(score_bps: u16, attended: u32, no_show: u32) -> [u8; REPUTATION_CELL_SIZE] {
        let mut d = [0u8; REPUTATION_CELL_SIZE];
        d[0..4].copy_from_slice(b"TNUP");
        d[4] = VERSION;
        d[5] = KIND_REPUTATION;
        d[6..8].copy_from_slice(&score_bps.to_le_bytes());
        for i in 0..32 {
            d[8 + i] = 0xaa; // attendee hash
            d[48 + i] = i as u8 + 9;
        }
        d[40..44].copy_from_slice(&attended.to_le_bytes());
        d[44..48].copy_from_slice(&no_show.to_le_bytes());
        d
    }

    #[test]
    fn event_creation_valid() {
        let ev = build_event(STATUS_OPEN, 0, 50);
        assert_eq!(validate_cell_data(&ev), Ok(CellKind::Event));
        assert_eq!(validate_group(&[], &[&ev]), Ok(()));
    }

    #[test]
    fn event_creation_rejects_nonzero_merkle() {
        let ev = build_event(STATUS_OPEN, 1, 50);
        assert_eq!(
            validate_group(&[], &[&ev]),
            Err(ValidationError::NonZeroMerkleRootOnCreate)
        );
    }

    #[test]
    fn event_creation_rejects_zero_capacity() {
        let ev = build_event(STATUS_OPEN, 0, 0);
        assert_eq!(
            validate_group(&[], &[&ev]),
            Err(ValidationError::ZeroCapacity)
        );
    }

    #[test]
    fn event_creation_rejects_settled_status() {
        let ev = build_event(STATUS_SETTLED, 0, 50);
        assert_eq!(
            validate_group(&[], &[&ev]),
            Err(ValidationError::InvalidStatusTransition)
        );
    }

    #[test]
    fn event_finalization_valid() {
        let old = build_event(STATUS_OPEN, 0, 50);
        let new = build_event(STATUS_SETTLED, 0x42, 50);
        assert_eq!(validate_group(&[&old], &[&new]), Ok(()));
    }

    #[test]
    fn event_finalization_rejects_zero_merkle() {
        let old = build_event(STATUS_OPEN, 0, 50);
        let new = build_event(STATUS_SETTLED, 0, 50);
        assert_eq!(
            validate_group(&[&old], &[&new]),
            Err(ValidationError::ZeroMerkleRootOnSettle)
        );
    }

    #[test]
    fn event_finalization_rejects_immutable_change() {
        let old = build_event(STATUS_OPEN, 0, 50);
        let mut new = build_event(STATUS_SETTLED, 0x42, 50);
        new[8] = 51; // capacity changed
        assert_eq!(
            validate_group(&[&old], &[&new]),
            Err(ValidationError::ImmutableFieldChanged)
        );
    }

    #[test]
    fn event_finalization_rejects_status_reverse() {
        let old = build_event(STATUS_SETTLED, 1, 50);
        let new = build_event(STATUS_OPEN, 0, 50);
        assert_eq!(
            validate_group(&[&old], &[&new]),
            Err(ValidationError::InvalidStatusTransition)
        );
    }

    #[test]
    fn reputation_creation_and_update_valid() {
        let first = build_rep(9000, 1, 0);
        assert_eq!(validate_group(&[], &[&first]), Ok(()));
        let updated = build_rep(8000, 1, 1);
        assert_eq!(validate_group(&[&first], &[&updated]), Ok(()));
    }

    #[test]
    fn reputation_rejects_score_above_10000() {
        let bad = build_rep(10001, 0, 0);
        assert_eq!(
            validate_cell_data(&bad),
            Err(ValidationError::InvalidScore)
        );
    }

    #[test]
    fn reputation_rejects_monotonicity_violation() {
        let old = build_rep(8000, 2, 1);
        let erased = build_rep(10000, 2, 0);
        assert_eq!(
            validate_group(&[&old], &[&erased]),
            Err(ValidationError::MonotonicityViolation)
        );
    }

    #[test]
    fn reputation_rejects_attendee_hash_change() {
        let old = build_rep(8000, 2, 1);
        let mut changed = build_rep(8000, 3, 1);
        changed[8] = 0xbb;
        assert_eq!(
            validate_group(&[&old], &[&changed]),
            Err(ValidationError::AttendeeHashChanged)
        );
    }

    #[test]
    fn rejects_bad_magic_version_kind_length() {
        let mut ev = build_event(STATUS_OPEN, 0, 50);
        let mut bad = ev;
        bad[0] = b'X';
        assert_eq!(validate_cell_data(&bad), Err(ValidationError::InvalidMagic));
        let mut bad2 = ev;
        bad2[4] = 2;
        assert_eq!(validate_cell_data(&bad2), Err(ValidationError::InvalidVersion));
        ev[5] = 9;
        assert_eq!(validate_cell_data(&ev), Err(ValidationError::InvalidKind));
        let short = build_event(STATUS_OPEN, 0, 50);
        assert_eq!(
            validate_cell_data(&short[..127]),
            Err(ValidationError::InvalidLength)
        );
        assert_eq!(
            validate_cell_data(&[0u8; 10]),
            Err(ValidationError::InvalidMagic)
        );
        // Critical CKB-VM invariant: NO ValidationError may ever map to exit code 0!
        assert_ne!(ValidationError::InvalidLength as i8, 0);
        assert_ne!(ValidationError::InvalidMagic as i8, 0);
        assert_ne!(ValidationError::AttendanceExceedsCapacity as i8, 0);
        assert_ne!(ValidationError::InvalidScriptArgs as i8, 0);
        assert_ne!(ValidationError::UnauthorizedIssuer as i8, 0);
    }

    const ISSUER: [u8; 32] = [0x55; 32];
    const OTHER_LOCK: [u8; 32] = [0x66; 32];

    fn event_args(id_hash: &[u8; 32], issuer: Option<&[u8; 32]>) -> [u8; 65] {
        let mut args = [0u8; 65];
        args[0] = KIND_EVENT;
        args[1..33].copy_from_slice(id_hash);
        if let Some(lock) = issuer {
            args[33..65].copy_from_slice(lock);
        }
        args
    }

    fn rep_args(id_hash: &[u8; 32], issuer: &[u8; 32]) -> [u8; 65] {
        let mut args = [0u8; 65];
        args[0] = KIND_REPUTATION;
        args[1..33].copy_from_slice(id_hash);
        args[33..65].copy_from_slice(issuer);
        args
    }

    fn set_counts(ev: &mut [u8; EVENT_CELL_SIZE], checked_in: u16, no_show: u16) {
        ev[124..126].copy_from_slice(&checked_in.to_le_bytes());
        ev[126..128].copy_from_slice(&no_show.to_le_bytes());
    }

    #[test]
    fn event_finalization_rejects_attendance_exceeding_capacity() {
        let old = build_event(STATUS_OPEN, 0, 50);
        let mut new = build_event(STATUS_SETTLED, 0x42, 50);
        set_counts(&mut new, 40, 11);
        assert_eq!(
            validate_group(&[&old], &[&new]),
            Err(ValidationError::AttendanceExceedsCapacity)
        );

        // Exactly equal to capacity is accepted.
        let mut ok = build_event(STATUS_SETTLED, 0x42, 50);
        set_counts(&mut ok, 40, 10);
        assert_eq!(validate_group(&[&old], &[&ok]), Ok(()));
    }

    #[test]
    fn script_args_rejects_kind_and_hash_mismatch() {
        let ev = build_event(STATUS_OPEN, 0, 50);
        let ev_hash: [u8; 32] = ev[28..60].try_into().unwrap();
        let args = event_args(&ev_hash, Some(&ISSUER));
        assert_eq!(
            validate_transaction(&args, &[], &[&ev], &[ISSUER]),
            Ok(())
        );

        // Wrong kind byte.
        let mut wrong_kind = args;
        wrong_kind[0] = KIND_REPUTATION;
        assert_eq!(
            validate_transaction(&wrong_kind, &[], &[&ev], &[ISSUER]),
            Err(ValidationError::InvalidScriptArgs)
        );

        // Mismatched id hash.
        let mut wrong_hash = args;
        wrong_hash[1] = wrong_hash[1].wrapping_add(1);
        assert_eq!(
            validate_transaction(&wrong_hash, &[], &[&ev], &[ISSUER]),
            Err(ValidationError::InvalidScriptArgs)
        );

        // Invalid args length.
        assert_eq!(
            validate_script_args(&args[..10], &[&ev], &[], &[ISSUER]),
            Err(ValidationError::InvalidScriptArgs)
        );
        // Invalid kind byte directly.
        let mut bad_kind = args;
        bad_kind[0] = 9;
        assert_eq!(
            validate_script_args(&bad_kind, &[&ev], &[], &[ISSUER]),
            Err(ValidationError::InvalidScriptArgs)
        );
    }

    #[test]
    fn script_args_rejects_unauthorized_issuer() {
        let ev = build_event(STATUS_OPEN, 0, 50);
        let ev_hash: [u8; 32] = ev[28..60].try_into().unwrap();
        let args = event_args(&ev_hash, Some(&ISSUER));
        // No matching input lock hash.
        assert_eq!(
            validate_transaction(&args, &[], &[&ev], &[OTHER_LOCK]),
            Err(ValidationError::UnauthorizedIssuer)
        );
        assert_eq!(
            validate_transaction(&args, &[], &[&ev], &[]),
            Err(ValidationError::UnauthorizedIssuer)
        );
    }

    #[test]
    fn authorized_issuer_creation_update_and_burn_accepted() {
        let old = build_event(STATUS_OPEN, 0, 50);
        let ev_hash: [u8; 32] = old[28..60].try_into().unwrap();
        let args = event_args(&ev_hash, Some(&ISSUER));

        // Creation (issuer lock present as transaction input).
        assert_eq!(
            validate_transaction(&args, &[], &[&old], &[OTHER_LOCK, ISSUER]),
            Ok(())
        );

        // Update/finalization.
        let mut new = build_event(STATUS_SETTLED, 0x42, 50);
        set_counts(&mut new, 3, 2);
        assert_eq!(
            validate_transaction(&args, &[&old], &[&new], &[ISSUER]),
            Ok(())
        );

        // Authorized burn/reclaim: 1 group input -> 0 group outputs.
        assert_eq!(
            validate_transaction(&args, &[&old], &[], &[ISSUER]),
            Ok(())
        );

        // Burn without issuer authorization fails (MissingOutputs, as before).
        assert_eq!(
            validate_transaction(&args, &[&old], &[], &[OTHER_LOCK]),
            Err(ValidationError::MissingOutputs)
        );

        // 33-byte permissionless args allow creation without issuer lock,
        // but still reject burn (MissingOutputs).
        let perm_args = &event_args(&ev_hash, None)[..33];
        assert_eq!(
            validate_transaction(perm_args, &[], &[&old], &[]),
            Ok(())
        );
        assert_eq!(
            validate_transaction(perm_args, &[&old], &[], &[]),
            Err(ValidationError::MissingOutputs)
        );
        // Empty legacy args reject burn too.
        assert_eq!(
            validate_transaction(&[], &[&old], &[], &[ISSUER]),
            Err(ValidationError::MissingOutputs)
        );

        // Reputation create/update with matching args.
        let first = build_rep(9000, 1, 0);
        let rep_hash: [u8; 32] = first[8..40].try_into().unwrap();
        let rargs = rep_args(&rep_hash, &ISSUER);
        assert_eq!(
            validate_transaction(&rargs, &[], &[&first], &[ISSUER]),
            Ok(())
        );
        let updated = build_rep(8000, 1, 1);
        assert_eq!(
            validate_transaction(&rargs, &[&first], &[&updated], &[ISSUER]),
            Ok(())
        );
        // Reputation args pointing at wrong attendee rejected.
        let mut bad_rep = rep_args(&rep_hash, &ISSUER);
        bad_rep[1] ^= 0xff;
        assert_eq!(
            validate_transaction(&bad_rep, &[], &[&first], &[ISSUER]),
            Err(ValidationError::InvalidScriptArgs)
        );
    }
}
