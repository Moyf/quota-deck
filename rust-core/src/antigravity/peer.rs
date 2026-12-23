//! Authenticate the **connected socket** before giving it any credential.
//! A live PID, executable name or listening port alone is not sufficient.
//! Same-user malware, like the user, can read its own home dir; this does
//! not attempt to sandbox a hostile process already acting as that user.
#[cfg(any(windows, target_os = "macos", test))]
fn allowed_image(image: &str, mac: bool) -> bool {
    let image = image.replace('\\', "/").to_ascii_lowercase();
    let Some((parent, binary)) = image.rsplit_once('/') else {
        return false;
    };
    let approved = if mac {
        matches!(
            binary,
            "language_server_macos"
                | "language_server_macos_arm"
                | "language_server_macos_arm64"
                | "language_server_macos_x64"
        )
    } else {
        matches!(
            binary,
            "language_server_windows_x64.exe" | "language_server_windows_arm64.exe"
        )
    };
    approved && parent.ends_with("/resources/app/extensions/antigravity/bin")
}

#[cfg(windows)]
pub(super) use win::{valid_file, verified};
#[cfg(all(windows, test))]
pub(super) use win::create_fixture;
#[cfg(windows)]
mod win {
    use super::allowed_image;
    use std::{mem::size_of, ptr::null_mut};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE},
        NetworkManagement::IpHelper::{
            GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCP_STATE_ESTAB,
            TCP_TABLE_OWNER_PID_CONNECTIONS,
        },
        Networking::WinSock::AF_INET,
        Security::{EqualSid, GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER},
        System::Threading::{
            GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    };
    struct Owned(HANDLE);
    impl Drop for Owned {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
    // TOKEN_USER points inside its own backing storage: keep both buffers
    // stable until EqualSid returns. The maximum SID length is 68 bytes.
    fn user(process: HANDLE, buf: &mut [usize; 64]) -> Option<*mut std::ffi::c_void> {
        let mut token = null_mut();
        let mut len = 0;
        // SAFETY: handles are live; the aligned buffer outlives this call.
        unsafe {
            if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
                return None;
            }
            let token = Owned(token);
            if GetTokenInformation(
                token.0,
                TokenUser,
                buf.as_mut_ptr().cast(),
                std::mem::size_of_val(buf) as u32,
                &mut len,
            ) == 0
            {
                return None;
            }
            Some((*(buf.as_ptr().cast::<TOKEN_USER>())).User.Sid)
        }
    }
    // An elevated Windows runner may assign files to the Administrators
    // group. Give only newly created test registries the expected user SID.
    #[cfg(test)]
    pub(crate) fn create_fixture(path: &std::path::Path) {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows_sys::Win32::Security::{
            Authorization::{SetSecurityInfo, SE_FILE_OBJECT},
            OWNER_SECURITY_INFORMATION,
        };
        let file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .access_mode(0x40000000 | 0x00080000) // GENERIC_WRITE | WRITE_OWNER
            .open(path)
            .unwrap();
        let mut buf = [0; 64];
        // SAFETY: the handle and the SID buffer stay live throughout the call.
        unsafe {
            let sid = user(GetCurrentProcess(), &mut buf).unwrap();
            assert_eq!(SetSecurityInfo(
                file.as_raw_handle(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
                sid, null_mut(), null_mut(), null_mut(),
            ), 0);
        }
    }

    pub(crate) fn valid_file(file: &std::fs::File, path: &std::path::Path) -> bool {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows_sys::Win32::{
            Foundation::LocalFree,
            Security::{
                Authorization::{GetSecurityInfo, SE_FILE_OBJECT},
                OWNER_SECURITY_INFORMATION,
            },
            Storage::FileSystem::GetFinalPathNameByHandleW,
        };
        if !file
            .metadata()
            .is_ok_and(|m| m.is_file() && m.file_attributes() & 0x400 == 0)
        {
            return false;
        }
        let handle = file.as_raw_handle();
        let mut name = vec![0u16; 32768];
        // SAFETY: the file stays open. Its owner SID points into the
        // descriptor; free the descriptor only after completing comparison.
        unsafe {
            let len =
                GetFinalPathNameByHandleW(handle, name.as_mut_ptr(), name.len() as u32, 0) as usize;
            if len == 0 || len >= name.len() {
                return false;
            }
            let actual = String::from_utf16_lossy(&name[..len]);
            if !actual
                .trim_start_matches(r"\\?\")
                .eq_ignore_ascii_case(path.to_string_lossy().trim_start_matches(r"\\?\"))
            {
                return false;
            }
            let mut buf = [0; 64];
            let Some(ours) = user(GetCurrentProcess(), &mut buf) else {
                return false;
            };
            let (mut sid, mut descriptor) = (null_mut(), null_mut());
            if GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                &mut sid,
                null_mut(),
                null_mut(),
                null_mut(),
                &mut descriptor,
            ) != 0
            {
                return false;
            }
            let matches = !sid.is_null() && EqualSid(ours, sid) != 0;
            LocalFree(descriptor);
            matches
        }
    }

    pub(crate) fn verified(pid: u32, server: u16, client: u16) -> bool {
        // SAFETY: Win32 fills caller-owned, size-checked buffers. Keep the
        // process handle open through the connection table lookup.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let process = Owned(handle);
            let (mut a, mut b) = ([0; 64], [0; 64]);
            let (Some(ours), Some(theirs)) =
                (user(GetCurrentProcess(), &mut a), user(process.0, &mut b))
            else {
                return false;
            };
            if EqualSid(ours, theirs) == 0 {
                return false;
            }
            let mut image = vec![0u16; 32768];
            let mut len = image.len() as u32;
            if QueryFullProcessImageNameW(process.0, 0, image.as_mut_ptr(), &mut len) == 0
                || !allowed_image(&String::from_utf16_lossy(&image[..len as usize]), false)
            {
                return false;
            }
            let mut bytes = 0;
            if GetExtendedTcpTable(
                null_mut(),
                &mut bytes,
                0,
                AF_INET as u32,
                TCP_TABLE_OWNER_PID_CONNECTIONS,
                0,
            ) != ERROR_INSUFFICIENT_BUFFER
                || !(4..=16_777_216).contains(&bytes)
            {
                return false;
            }
            let mut table = vec![0u32; (bytes as usize).div_ceil(4)];
            if GetExtendedTcpTable(
                table.as_mut_ptr().cast(),
                &mut bytes,
                0,
                AF_INET as u32,
                TCP_TABLE_OWNER_PID_CONNECTIONS,
                0,
            ) != 0
            {
                return false;
            }
            let count = table[0] as usize;
            if count > std::mem::size_of_val(&table[1..]) / size_of::<MIB_TCPROW_OWNER_PID>() {
                return false;
            }
            let rows = std::slice::from_raw_parts(
                table[1..].as_ptr().cast::<MIB_TCPROW_OWNER_PID>(),
                count,
            );
            let loopback = u32::from_ne_bytes([127, 0, 0, 1]);
            rows.iter().any(|row| {
                row.dwOwningPid == pid
                    && row.dwState == MIB_TCP_STATE_ESTAB as u32
                    && row.dwLocalAddr == loopback
                    && row.dwRemoteAddr == loopback
                    && row.dwLocalPort == u32::from(server.to_be())
                    && row.dwRemotePort == u32::from(client.to_be())
            })
        }
    }
}

#[cfg(target_os = "macos")]
pub(super) fn verified(pid: u32, server: u16, client: u16) -> bool {
    use std::process::{Command, Stdio};
    // Query just the claimed process, this user's connected reverse tuple,
    // and no other process. No hub strings or credentials in argv or env.
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    let mut path = [0u8; 4096];
    let n = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    if n <= 0
        || !allowed_image(
            String::from_utf8_lossy(&path[..n as usize]).trim_end_matches('\0'),
            true,
        )
    {
        return false;
    }
    let uid = unsafe { libc::geteuid() };
    let Ok(mut child) = Command::new("/usr/sbin/lsof")
        .env_clear()
        .args([
            "-nP",
            "-a",
            "-p",
            &pid.to_string(),
            "-u",
            &uid.to_string(),
            &format!("-i4TCP@127.0.0.1:{client}"),
            "-sTCP:ESTABLISHED",
            "-Fn",
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
    else {
        return false;
    };
    // A timed-out blocking task must not leave an orphaned helper behind.
    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(None) if start.elapsed() < std::time::Duration::from_millis(700) => {
                std::thread::sleep(std::time::Duration::from_millis(10))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
    use std::io::Read;
    let Some(pipe) = child.stdout.take() else {
        return false;
    };
    let mut bytes = Vec::new();
    if pipe.take(4097).read_to_end(&mut bytes).is_err() || bytes.len() > 4096 {
        return false;
    }
    let expected = format!("n127.0.0.1:{server}->127.0.0.1:{client}");
    String::from_utf8_lossy(&bytes)
        .lines()
        .any(|line| line == expected)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(super) fn verified(_: u32, _: u16, _: u16) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_unrelated_or_renamed_images() {
        let dir = "/app/Resources/app/extensions/antigravity/bin/";
        assert!(allowed_image(
            &format!("{dir}language_server_macos_arm"),
            true
        ));
        assert!(allowed_image(
            &format!("{dir}language_server_windows_x64.exe"),
            false
        ));
        assert!(!allowed_image(
            "C:/tmp/language_server_windows_x64.exe",
            false
        ));
        assert!(!allowed_image(&format!("{dir}other.exe"), false));
    }
}
