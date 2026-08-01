Option Explicit

Dim shell, fso, appRoot, powerShell, command
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

appRoot = fso.GetParentFolderName(WScript.ScriptFullName)
powerShell = shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
command = """" & powerShell & """ -NoProfile -ExecutionPolicy Bypass -File """ & appRoot & "\start.ps1"""

WScript.Quit shell.Run(command, 0, True)
