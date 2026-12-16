Option Explicit

Dim files, shell, folder, node, entry, command
Set files = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
folder = files.GetParentFolderName(WScript.ScriptFullName)
node = files.BuildPath(files.GetParentFolderName(folder), "Runner\node.exe")
entry = files.BuildPath(folder, "sidebar.mjs")

shell.CurrentDirectory = folder
command = Chr(34) & node & Chr(34) & " --disable-warning=ExperimentalWarning " _
    & Chr(34) & entry & Chr(34) & " --once"
WScript.Quit shell.Run(command, 0, True)
