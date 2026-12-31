Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = "F:\Develop\AI\sillytavern"
shell.Run """C:\Program Files\nodejs\node.exe"" ""F:\Develop\AI\sillytavern\scripts\serve-5500.mjs""", 0, False
