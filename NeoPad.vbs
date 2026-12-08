' NeoPad launcher — starts the local server hidden and opens the app window.
Option Explicit

Dim fso, sh, here
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = here

On Error Resume Next
sh.Run "pythonw.exe """ & here & "\app.py""", 0, False
If Err.Number <> 0 Then
    Err.Clear
    sh.Run "python.exe """ & here & "\app.py""", 0, False
End If
If Err.Number <> 0 Then
    Err.Clear
    sh.Run "py.exe """ & here & "\app.py""", 0, False
End If

If Err.Number <> 0 Then
    MsgBox "Не удалось найти Python." & vbCrLf & vbCrLf & _
           "Установите Python 3 и добавьте его в PATH," & vbCrLf & _
           "либо запустите NeoPad.bat вручную.", _
           vbCritical, "NeoPad"
End If
