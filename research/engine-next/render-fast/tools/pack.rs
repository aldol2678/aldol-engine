#![no_std]
#[panic_handler] fn p(_: &core::panic::PanicInfo) -> ! { loop {} }
// 물리 메모리의 f64 목록을 검사하고 f32 표로 옮긴다. 거부하면 음수
#[no_mangle] pub unsafe extern "C" fn pack(src: *const f64, dst: *mut f32, cap: u32) -> i32 {
    let n = *src; if !(n >= 0.0 && n <= cap as f64) { return -1 } let n = n as usize; let r = src.add(1); let mut last = -1.0;
    for k in 0..n { let q = r.add(k * 13); let i = *q; if !(i > last && i < cap as f64) || i as i32 as f64 != i { return -2 } last = i;
        let mut u = 0.0; for c in 1..4 { let v = *q.add(c); if !(v >= -1e9 && v <= 1e9) { return -3 } } for c in 4..8 { let v = *q.add(c); u += v * v; } if !(u > 0.999 && u < 1.001) { return -4 } }
    for k in 0..n { let q = r.add(k * 13); let o = dst.add(*q as usize * 8); for c in 0..3 { *o.add(c) = *q.add(1 + c) as f32 } for c in 0..4 { *o.add(4 + c) = *q.add(4 + c) as f32 } }
    n as i32 }
