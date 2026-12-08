' NeoPad fallback launcher: starts the bundled Python without a console window.
Option Explicit

Dim fso, sh, here, pythonw, script
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

here = fso.GetParentFolderName(WScript.ScriptFullName)
pythonw = here & "\python\pythonw.exe"
script = here & "\app.py"

If Not fso.FileExists(pythonw) Then
    MsgBox "Не найден python\pythonw.exe." & vbCrLf & vbCrLf & _
           "Распакуйте архив NeoPad полностью, сохранив папку python.", _
           vbCritical, "NeoPad"
    WScript.Quit 1
End If

If Not fso.FileExists(script) Then
    MsgBox "Не найден app.py рядом с NeoPad.vbs." & vbCrLf & vbCrLf & _
           "Распакуйте архив NeoPad полностью.", _
           vbCritical, "NeoPad"
    WScript.Quit 1
End If

sh.CurrentDirectory = here
sh.Run """" & pythonw & """ """ & script & """", 0, False
