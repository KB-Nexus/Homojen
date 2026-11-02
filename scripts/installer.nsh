; Eski sürümler "C:\Program Files\Homojen" altına (tüm kullanıcılar için) kuruluyordu ve her
; güncellemede yönetici şifresi istiyordu. Yeni kurulum kullanıcı klasörüne yapılır; eski
; kurulum varsa bir kereye mahsus yönetici onayıyla kaldırılır.
!macro customInstall
  ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${if} $0 != ""
  ${andIf} $0 != $INSTDIR
  ${andIf} ${FileExists} "$0\${UNINSTALL_FILENAME}"
    ExecShell "runas" "$0\${UNINSTALL_FILENAME}" "/S /allusers"
  ${endif}
!macroend
