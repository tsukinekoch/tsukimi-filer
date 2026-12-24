//! Windows' own thumbnails (the ones Explorer shows) for files the web view
//! cannot draw itself: videos, PDFs, Photoshop, CAD and Office files when a
//! thumbnail handler for them is installed.
//!
//! The picture comes back as a BMP file in memory (no image crate needed);
//! the UI shows it through a data URL.

/// A BMP file of a 32-bit top-down picture. Alpha is set opaque: browsers
/// treat BMP alpha inconsistently, and thumbnails are drawn on a plain box.
#[cfg_attr(not(windows), allow(dead_code))] // used on Windows, and by the test
pub fn bmp(width: u32, height: u32, bgra: &[u8]) -> Vec<u8> {
    let pixels = (width * height * 4) as usize;
    let mut out = Vec::with_capacity(54 + pixels);
    out.extend(b"BM");
    out.extend(((54 + pixels) as u32).to_le_bytes());
    out.extend([0u8; 4]);
    out.extend(54u32.to_le_bytes()); // pixel data offset
    out.extend(40u32.to_le_bytes()); // BITMAPINFOHEADER
    out.extend((width as i32).to_le_bytes());
    out.extend((-(height as i32)).to_le_bytes()); // top-down
    out.extend(1u16.to_le_bytes());
    out.extend(32u16.to_le_bytes());
    out.extend([0u8; 24]); // BI_RGB, size, resolution, palette
    let (pixels, _) = bgra.as_chunks::<4>();
    for px in pixels.iter().take((width * height) as usize) {
        out.extend([px[0], px[1], px[2], 255]);
    }
    out
}

#[cfg(windows)]
pub fn thumbnail(path: &std::path::Path, size: u32) -> Option<Vec<u8>> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, DeleteDC, DeleteObject, GetDIBits, GetObjectW, BITMAP, BITMAPINFO,
        BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
    };
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{
        IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_THUMBNAILONLY,
    };

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let factory: IShellItemImageFactory =
            SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None).ok()?;
        let side = size as i32;
        let hbmp = factory
            .GetImage(SIZE { cx: side, cy: side }, SIIGBF_THUMBNAILONLY)
            .ok()?;
        let obj = HGDIOBJ(hbmp.0);
        let mut info = BITMAP::default();
        let got = GetObjectW(
            obj,
            std::mem::size_of::<BITMAP>() as i32,
            Some(&mut info as *mut _ as *mut _),
        );
        let result = (|| {
            if got == 0 || info.bmWidth <= 0 || info.bmHeight == 0 {
                return None;
            }
            let (w, h) = (info.bmWidth as u32, info.bmHeight.unsigned_abs());
            let mut bi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w as i32,
                    biHeight: -(h as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut buf = vec![0u8; (w * h * 4) as usize];
            let dc = CreateCompatibleDC(None);
            let lines = GetDIBits(
                dc,
                hbmp,
                0,
                h,
                Some(buf.as_mut_ptr() as *mut _),
                &mut bi,
                DIB_RGB_COLORS,
            );
            let _ = DeleteDC(dc);
            (lines > 0).then(|| bmp(w, h, &buf))
        })();
        let _ = DeleteObject(obj);
        result
    }
}

#[cfg(not(windows))]
pub fn thumbnail(_path: &std::path::Path, _size: u32) -> Option<Vec<u8>> {
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn bmp_header_and_pixels() {
        let b = super::bmp(2, 1, &[1, 2, 3, 0, 4, 5, 6, 9]);
        assert_eq!(&b[..2], b"BM");
        assert_eq!(b.len(), 54 + 8);
        assert_eq!(
            i32::from_le_bytes(b[22..26].try_into().unwrap()),
            -1,
            "top-down"
        );
        assert_eq!(&b[54..], &[1, 2, 3, 255, 4, 5, 6, 255]);
    }
}
