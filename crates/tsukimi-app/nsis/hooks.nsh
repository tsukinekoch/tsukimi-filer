; If Tsukimi was set to open folders and Win+E, uninstalling it must give
; that back to Explorer, or folders would no longer open. Only keys that
; still point at this installation are removed.

!macro TSUKIMI_UNSET KEY CMD
  ReadRegStr $0 HKCU "${KEY}\command" ""
  StrCmp $0 '${CMD}' 0 +2
    DeleteRegKey HKCU "${KEY}"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro TSUKIMI_UNSET "Software\Classes\Folder\shell\open" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  !insertmacro TSUKIMI_UNSET "Software\Classes\Folder\shell\explore" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  ReadRegStr $0 HKCU "Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\opennewwindow\command" ""
  StrCmp $0 '"$INSTDIR\${MAINBINARYNAME}.exe"' 0 +2
    DeleteRegKey HKCU "Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
