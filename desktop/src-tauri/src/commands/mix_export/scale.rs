//! Center-of-pixel bilinear resampling in NV12. One map per axis and plane,
//! computed once per job. The crop follows renderPlan.geometry for fill.
use super::SilentExport;

struct Tap {
    a: usize,
    b: usize,
    weight: u32,
}
fn axis(src: usize, dst: usize, scale: f64, position: f64, stride: usize) -> Vec<Tap> {
    let origin = (src as f64 - dst as f64 / scale) * position;
    (0..dst)
        .map(|i| {
            let p = (origin + (i as f64 + 0.5) / scale - 0.5).clamp(0.0, (src - 1) as f64);
            let a = p as usize;
            Tap {
                a: a * stride,
                b: (a + 1).min(src - 1) * stride,
                weight: (p.fract() * 256.).round() as u32,
            }
        })
        .collect()
}
struct Plane {
    x: Vec<Tap>,
    y: Vec<Tap>,
}
impl Plane {
    fn draw<const C: usize>(&self, src: &[u8], dst: &mut [u8]) {
        for (row, y) in dst.chunks_exact_mut(self.x.len() * C).zip(&self.y) {
            for (pixel, x) in row.chunks_exact_mut(C).zip(&self.x) {
                for (i, p) in pixel.iter_mut().enumerate() {
                    let mix = |r: usize| {
                        (256 - x.weight) * src[r + x.a + i] as u32
                            + x.weight * src[r + x.b + i] as u32
                    };
                    *p = (((256 - y.weight) * mix(y.a) + y.weight * mix(y.b) + 32768) >> 16) as u8;
                }
            }
        }
    }
}
pub(super) struct Scale {
    luma: Plane,
    chroma: Plane,
    input: usize,
    output: usize,
}
impl Scale {
    pub fn new(w: usize, h: usize, req: &SilentExport) -> Self {
        let (dw, dh) = (req.width as usize, req.height as usize);
        let scale = (dw as f64 / w as f64).max(dh as f64 / h as f64);
        let plane = |c| Plane {
            x: axis(w / c, dw / c, scale, req.position, c),
            y: axis(h / c, dh / c, scale, req.position, w),
        };
        Self {
            luma: plane(1),
            chroma: plane(2),
            input: w * h,
            output: dw * dh,
        }
    }
    pub fn draw(&self, src: &[u8], dst: &mut [u8]) {
        let (y, uv) = src.split_at(self.input);
        let (dy, duv) = dst.split_at_mut(self.output);
        self.luma.draw::<1>(y, dy);
        self.chroma.draw::<2>(uv, duv);
    }
}
