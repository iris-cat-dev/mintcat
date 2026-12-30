fn main() {
    // Only desktop packaging downloads the ZIPs. Tauri also walks this directory in dev.
    if tauri_build::is_dev() {
        std::fs::create_dir_all("target/game-assets").expect("create game asset directory");
    }
    tauri_build::build()
}

// requireAdministrator
// fn main() {
//     let mut windows = tauri_build::WindowsAttributes::new();
//     windows = windows.app_manifest(
//         r#"
// <assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
//   <dependency>
//     <dependentAssembly>
//       <assemblyIdentity
//         type="win32"
//         name="Microsoft.Windows.Common-Controls"
//         version="6.0.0.0"
//         processorArchitecture="*"
//         publicKeyToken="6595b64144ccf1df"
//         language="*"
//       />
//     </dependentAssembly>
//   </dependency>
//   <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
//     <security>
//         <requestedPrivileges>
//             <requestedExecutionLevel level="requireAdministrator" uiAccess="false" />
//         </requestedPrivileges>
//     </security>
//   </trustInfo>
// </assembly>
// "#,
//     );
//     tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
//         .expect("failed to run build script");
// }
