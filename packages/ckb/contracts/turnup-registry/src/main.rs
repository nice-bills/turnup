#![cfg_attr(target_arch = "riscv64", no_std, no_main)]

//! CKB Type Script entry point for `turnup-registry`.
//!
//! Runs on CKB-VM (`riscv64imac-unknown-none-elf`) using direct CKB syscalls
//! with zero external crate dependencies. On host targets it compiles as a
//! normal binary so `cargo test` exercises the shared validation library.

#[cfg(target_arch = "riscv64")]
mod sys {
    use turnup_registry::{EVENT_CELL_SIZE, REPUTATION_CELL_SIZE};

    pub const SYS_EXIT: u64 = 93;
    pub const SYS_LOAD_CELL_DATA: u64 = 2092;

    pub const SOURCE_GROUP_INPUT: u64 = 0x0100_0000_0000_0001;
    pub const SOURCE_GROUP_OUTPUT: u64 = 0x0100_0000_0000_0002;

    pub const MAX_CELLS: usize = 16;
    pub const MAX_DATA_LEN: usize = if EVENT_CELL_SIZE > REPUTATION_CELL_SIZE {
        EVENT_CELL_SIZE
    } else {
        REPUTATION_CELL_SIZE
    };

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
                Err(()) => return Err(20),
            }
        }
        // Probe one more cell to distinguish exactly MAX_CELLS from overflow.
        let mut probe = [0u8; MAX_DATA_LEN];
        match load_cell_data(&mut probe, MAX_CELLS, source) {
            Ok(None) => Ok(count),
            _ => Err(21),
        }
    }

    pub fn run() -> i8 {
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

        match turnup_registry::validate_group(&inputs[..input_count], &outputs[..output_count]) {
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
    let _ = turnup_registry::validate_group(&[], &[]);
}
