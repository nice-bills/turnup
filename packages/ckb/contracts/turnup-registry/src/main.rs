#![cfg_attr(target_arch = "riscv64", no_std, no_main)]

//! CKB Type Script entry point for `turnup-registry`.
//!
//! Runs on CKB-VM (`riscv64imac-unknown-none-elf`) using direct CKB syscalls
//! with zero external crate dependencies. On host targets it compiles as a
//! normal binary so `cargo test` exercises the shared validation library.

#[cfg(target_arch = "riscv64")]
mod sys {
    use turnup_registry::{
        ValidationError, EVENT_CELL_SIZE, REPUTATION_CELL_SIZE,
    };

    pub const SYS_EXIT: u64 = 93;
    pub const SYS_LOAD_CELL_BY_FIELD: u64 = 2081;
    pub const SYS_LOAD_SCRIPT: u64 = 2084;
    pub const SYS_LOAD_CELL_DATA: u64 = 2092;

    pub const SOURCE_INPUT: u64 = 1;
    pub const SOURCE_GROUP_INPUT: u64 = 0x0100_0000_0000_0001;
    pub const SOURCE_GROUP_OUTPUT: u64 = 0x0100_0000_0000_0002;

    pub const CELL_FIELD_LOCK_HASH: u64 = 1;

    pub const MAX_CELLS: usize = 16;
    pub const MAX_DATA_LEN: usize = if EVENT_CELL_SIZE > REPUTATION_CELL_SIZE {
        EVENT_CELL_SIZE
    } else {
        REPUTATION_CELL_SIZE
    };
    pub const MAX_SCRIPT_LEN: usize = 256;
    pub const MAX_INPUT_LOCKS: usize = 64;

    // Loader-level exit codes (kept out of the ValidationError i8 range 1..=23
    // so they cannot be confused with validation failures).
    pub const EXIT_LOAD_CELL_FAILED: i8 = 101;
    pub const EXIT_TOO_MANY_GROUP_CELLS: i8 = 102;
    pub const EXIT_LOAD_INPUT_LOCK_FAILED: i8 = 103;

    #[inline(always)]
    unsafe fn raw_syscall(
        a0: u64,
        a1: u64,
        a2: u64,
        a3: u64,
        a4: u64,
        a5: u64,
        a7: u64,
    ) -> u64 {
        let mut out = a0;
        core::arch::asm!(
            "ecall",
            inout("a0") out,
            in("a1") a1,
            in("a2") a2,
            in("a3") a3,
            in("a4") a4,
            in("a5") a5,
            in("a7") a7,
        );
        out
    }

    pub fn exit(code: i8) -> ! {
        unsafe {
            raw_syscall(code as u64, 0, 0, 0, 0, 0, SYS_EXIT);
        }
        loop {}
    }

    /// Returns Ok(Some(len)) when the cell exists, Ok(None) at end of group,
    /// Err(()) when the data does not fit in `buf` or another syscall error occurs.
    fn load_cell_data(buf: &mut [u8], index: usize, source: u64) -> Result<Option<usize>, ()> {
        let mut actual_len: u64 = buf.len() as u64;
        let ret = unsafe {
            raw_syscall(
                buf.as_mut_ptr() as u64,
                (&mut actual_len as *mut u64) as u64,
                0,
                index as u64,
                source,
                0,
                SYS_LOAD_CELL_DATA,
            )
        };
        match ret {
            0 => {
                if actual_len > buf.len() as u64 {
                    Err(())
                } else {
                    Ok(Some(actual_len as usize))
                }
            }
            // IndexOutOfBound marks the end of the group iteration.
            1 => Ok(None),
            _ => Err(()),
        }
    }

    fn collect_group(
        source: u64,
        bufs: &mut [[u8; MAX_DATA_LEN]; MAX_CELLS],
        lens: &mut [usize; MAX_CELLS],
    ) -> Result<usize, i8> {
        let mut count = 0usize;
        while count < MAX_CELLS {
            match load_cell_data(&mut bufs[count], count, source) {
                Ok(Some(len)) => {
                    lens[count] = len;
                    count += 1;
                }
                Ok(None) => return Ok(count),
                Err(()) => return Err(EXIT_LOAD_CELL_FAILED),
            }
        }
        // Probe one more cell to distinguish exactly MAX_CELLS from overflow.
        let mut probe = [0u8; MAX_DATA_LEN];
        match load_cell_data(&mut probe, MAX_CELLS, source) {
            Ok(None) => Ok(count),
            _ => Err(EXIT_TOO_MANY_GROUP_CELLS),
        }
    }

    /// Load the currently executing script (the molecule-encoded `Script` of
    /// this group's type script) into `buf`.
    fn load_script(buf: &mut [u8]) -> Result<usize, i8> {
        let mut actual_len: u64 = buf.len() as u64;
        let ret = unsafe {
            raw_syscall(
                buf.as_mut_ptr() as u64,
                (&mut actual_len as *mut u64) as u64,
                0,
                0,
                0,
                0,
                SYS_LOAD_SCRIPT,
            )
        };
        if ret != 0 || actual_len > buf.len() as u64 {
            return Err(ValidationError::InvalidScriptArgs as i8);
        }
        Ok(actual_len as usize)
    }

    /// Parse the `args` Bytes field out of a molecule-encoded `Script` table
    /// without panicking on malformed input.
    fn extract_script_args(script: &[u8]) -> Result<&[u8], i8> {
        let err = ValidationError::InvalidScriptArgs as i8;
        if script.len() < 16 {
            return Err(err);
        }
        let total_size = u32::from_le_bytes([script[0], script[1], script[2], script[3]]) as usize;
        if total_size > script.len() {
            return Err(err);
        }
        // Script is a molecule table with 3 fields:
        //   code_hash (32B), hash_type (1B), args (Bytes).
        // The field offsets table begins at byte 4; args offset is at [12..16].
        let args_offset =
            u32::from_le_bytes([script[12], script[13], script[14], script[15]]) as usize;
        let len_end = match args_offset.checked_add(4) {
            Some(v) => v,
            None => return Err(err),
        };
        if len_end > total_size {
            return Err(err);
        }
        let args_len = u32::from_le_bytes([
            script[args_offset],
            script[args_offset + 1],
            script[args_offset + 2],
            script[args_offset + 3],
        ]) as usize;
        let start = len_end;
        let end = match start.checked_add(args_len) {
            Some(v) => v,
            None => return Err(err),
        };
        if end > total_size {
            return Err(err);
        }
        Ok(&script[start..end])
    }

    /// Collect the `lock_hash` field (32 bytes) of every transaction input.
    fn load_input_lock_hashes(hashes: &mut [[u8; 32]; MAX_INPUT_LOCKS]) -> Result<usize, i8> {
        let mut count = 0usize;
        let mut buf = [0u8; 32];
        loop {
            if count >= MAX_INPUT_LOCKS {
                return Err(EXIT_LOAD_INPUT_LOCK_FAILED);
            }
            let mut actual_len: u64 = buf.len() as u64;
            let ret = unsafe {
                raw_syscall(
                    buf.as_mut_ptr() as u64,
                    (&mut actual_len as *mut u64) as u64,
                    0,
                    count as u64,
                    SOURCE_INPUT,
                    CELL_FIELD_LOCK_HASH,
                    SYS_LOAD_CELL_BY_FIELD,
                )
            };
            match ret {
                0 => {
                    if actual_len != 32 {
                        return Err(EXIT_LOAD_INPUT_LOCK_FAILED);
                    }
                    hashes[count] = buf;
                    count += 1;
                }
                // IndexOutOfBound marks the end of the transaction inputs.
                1 => return Ok(count),
                _ => return Err(EXIT_LOAD_INPUT_LOCK_FAILED),
            }
        }
    }

    pub fn run() -> i8 {
        let mut script_buf = [0u8; MAX_SCRIPT_LEN];
        let script_len = match load_script(&mut script_buf) {
            Ok(len) => len,
            Err(code) => return code,
        };
        let script_args = match extract_script_args(&script_buf[..script_len]) {
            Ok(args) => args,
            Err(code) => return code,
        };

        let mut lock_hashes = [[0u8; 32]; MAX_INPUT_LOCKS];
        let lock_count = match load_input_lock_hashes(&mut lock_hashes) {
            Ok(c) => c,
            Err(code) => return code,
        };

        let mut input_bufs = [[0u8; MAX_DATA_LEN]; MAX_CELLS];
        let mut input_lens = [0usize; MAX_CELLS];
        let mut output_bufs = [[0u8; MAX_DATA_LEN]; MAX_CELLS];
        let mut output_lens = [0usize; MAX_CELLS];

        let input_count = match collect_group(SOURCE_GROUP_INPUT, &mut input_bufs, &mut input_lens) {
            Ok(c) => c,
            Err(code) => return code,
        };
        let output_count =
            match collect_group(SOURCE_GROUP_OUTPUT, &mut output_bufs, &mut output_lens) {
                Ok(c) => c,
                Err(code) => return code,
            };

        let mut inputs: [&[u8]; MAX_CELLS] = [&[]; MAX_CELLS];
        for i in 0..input_count {
            inputs[i] = &input_bufs[i][..input_lens[i]];
        }
        let mut outputs: [&[u8]; MAX_CELLS] = [&[]; MAX_CELLS];
        for i in 0..output_count {
            outputs[i] = &output_bufs[i][..output_lens[i]];
        }

        match turnup_registry::validate_transaction(
            script_args,
            &inputs[..input_count],
            &outputs[..output_count],
            &lock_hashes[..lock_count],
        ) {
            Ok(()) => 0,
            Err(e) => e as i8,
        }
    }
}

#[cfg(target_arch = "riscv64")]
#[panic_handler]
fn panic_handler(_info: &core::panic::PanicInfo) -> ! {
    sys::exit(99)
}

#[cfg(target_arch = "riscv64")]
#[no_mangle]
pub extern "C" fn __turnup_main() -> i8 {
    sys::run()
}

#[cfg(target_arch = "riscv64")]
core::arch::global_asm!(
    ".global _start",
    "_start:",
    "call __turnup_main",
    "li a7, 93",
    "ecall",
    "unimp",
);

#[cfg(not(target_arch = "riscv64"))]
fn main() {
    // Host binary stub: the on-chain entry point only runs on CKB-VM.
    let _ = turnup_registry::validate_transaction(&[], &[], &[], &[]);
}
