//! Canonical npm Windows launchers: how qualification recognises a CLI the
//! person installed with npm.
pub fn npm_windows_cmd_shim(target: &str) -> String {
    format!("@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n\nIF EXIST \"%dp0%\\node.exe\" (\n  SET \"_prog=%dp0%\\node.exe\"\n) ELSE (\n  SET \"_prog=node\"\n  SET PATHEXT=%PATHEXT:;.JS;=;%\n)\n\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\{target}\" %*\n")
}

pub fn npm_windows_posix_shim(target: &str) -> String {
    format!("#!/bin/sh\nbasedir=$(dirname \"$(echo \"$0\" | sed -e 's,\\\\,/,g')\")\n\ncase `uname` in\n    *CYGWIN*|*MINGW*|*MSYS*)\n        if command -v cygpath > /dev/null 2>&1; then\n            basedir=`cygpath -w \"$basedir\"`\n        fi\n    ;;\nesac\n\nif [ -x \"$basedir/node\" ]; then\n  exec \"$basedir/node\"  \"$basedir/{target}\" \"$@\"\nelse \n  exec node  \"$basedir/{target}\" \"$@\"\nfi\n")
}

pub fn npm_windows_powershell_shim(target: &str) -> String {
    let invoke = format!("\"$basedir/{target}\"");
    format!("#!/usr/bin/env pwsh\n$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n\n$exe=\"\"\nif ($PSVersionTable.PSVersion -lt \"6.0\" -or $IsWindows) {{\n  # Fix case when both the Windows and Linux builds of Node\n  # are installed in the same directory\n  $exe=\".exe\"\n}}\n$ret=0\nif (Test-Path \"$basedir/node$exe\") {{\n  # Support pipeline input\n  if ($MyInvocation.ExpectingInput) {{\n    $input | & \"$basedir/node$exe\"  {invoke} $args\n  }} else {{\n    & \"$basedir/node$exe\"  {invoke} $args\n  }}\n  $ret=$LASTEXITCODE\n}} else {{\n  # Support pipeline input\n  if ($MyInvocation.ExpectingInput) {{\n    $input | & \"node$exe\"  {invoke} $args\n  }} else {{\n    & \"node$exe\"  {invoke} $args\n  }}\n  $ret=$LASTEXITCODE\n}}\nexit $ret\n")
}


