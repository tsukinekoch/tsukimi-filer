//! Stands in for "another app": shows one standard file dialog and prints
//! what it returned. `host <save|open|multi|folder|custom> [folder]`.

#[cfg(windows)]
fn main() {
    use windows::core::*;
    use windows::Win32::System::Com::*;
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::*;

    let mode = std::env::args().nth(1).unwrap_or_else(|| "save".into());
    let folder = std::env::args().nth(2);
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().unwrap();
        let types = [
            COMDLG_FILTERSPEC { pszName: w!("PNG"), pszSpec: w!("*.png") },
            COMDLG_FILTERSPEC { pszName: w!("Text"), pszSpec: w!("*.txt") },
        ];
        let set_folder = |d: &IFileDialog| {
            if let Some(f) = &folder {
                let f = HSTRING::from(f.as_str());
                if let Ok(item) = SHCreateItemFromParsingName::<_, _, IShellItem>(&f, None) {
                    let _ = d.SetFolder(&item);
                }
            }
        };
        let path = |i: &IShellItem| i.GetDisplayName(SIGDN_FILESYSPATH).map(|p| p.to_string().unwrap()).unwrap_or_default();
        let out: Result<Vec<String>> = (|| {
            match mode.as_str() {
                "save" | "custom" => {
                    let d: IFileSaveDialog = CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?;
                    d.SetFileTypes(&types)?;
                    d.SetFileName(w!("pigeon.png"))?;
                    d.SetDefaultExtension(w!("png"))?;
                    set_folder(&d.cast()?);
                    if mode == "custom" {
                        let c: IFileDialogCustomize = d.cast()?;
                        c.AddCheckButton(100, w!("Embed fonts"), true)?;
                        c.AddComboBox(101)?;
                        c.AddControlItem(101, 1, w!("Quality: high"))?;
                        c.SetSelectedControlItem(101, 1)?;
                    }
                    d.Show(None)?;
                    Ok(vec![path(&d.GetResult()?)])
                }
                "open" | "multi" | "folder" => {
                    let d: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
                    let mut o = d.GetOptions()?;
                    if mode == "multi" { o |= FOS_ALLOWMULTISELECT; }
                    if mode == "folder" { o |= FOS_PICKFOLDERS; } else { d.SetFileTypes(&types[1..])?; }
                    d.SetOptions(o)?;
                    set_folder(&d.cast()?);
                    d.Show(None)?;
                    let r = d.GetResults()?;
                    let mut v = vec![];
                    for i in 0..r.GetCount()? { v.push(path(&r.GetItemAt(i)?)); }
                    Ok(v)
                }
                m => panic!("unknown mode {m}"),
            }
        })();
        match out {
            Ok(v) => println!("RESULT {}", v.join(" | ")),
            Err(e) => println!("CANCEL {e}"),
        }
    }
}

#[cfg(not(windows))]
fn main() {}
