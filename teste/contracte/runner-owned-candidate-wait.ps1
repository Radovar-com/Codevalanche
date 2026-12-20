# Execute the real -DupaBuild block against a small synthetic checkout/profile.
# No runner startup, profile reset, installed executable, CIM or build runs.
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
Import-Module (Join-Path $PSScriptRoot '../lib/Runner-BuildGuard.psm1') -Force
$tokens=$null;$errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile((Join-Path $PSScriptRoot '../run.ps1'),[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'Runner syntax invalid.'}
$branch=@($ast.FindAll({param($item) $item -is [System.Management.Automation.Language.IfStatementAst] -and $item.Clauses[0].Item1.Extent.Text -eq '$DupaBuild'},$true))
if($branch.Count -ne 1){throw 'Expected one owned-build runner block.'}
$block=$branch[0].Clauses[0].Item2.Extent.Text
$script:WaitBlock=[scriptblock]::Create($block.Substring(1,$block.Length-2))

$tempBase=Assert-PlaylistPlainPath ([IO.Path]::GetTempPath())
$scratch=Assert-PlaylistPlainPath (Join-Path $tempBase ('cvw-'+[guid]::NewGuid().ToString('N').Substring(0,8)))
if(-not $scratch.StartsWith($tempBase.TrimEnd('\','/')+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Fixture escaped temporary root.'}
New-Item -ItemType Directory -Path $scratch | Out-Null
$script:Repo=Join-Path $scratch 'git'
function Git-Fixture {
    $answer=& git -C $script:Repo -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false -c core.hooksPath=NUL @args
    if($LASTEXITCODE -ne 0){throw 'Synthetic Git operation failed.'}
    return $answer
}
function Put-Json($Path,$Value){$Value|ConvertTo-Json -Compress|Set-Content -LiteralPath $Path -Encoding utf8}
function New-Fixture($Name,$Source) {
    $root=Join-Path $scratch $Name
    $layout=@{Root=$root;Control=(Join-Path $root 'control');Stage=(Join-Path $root 'stage')}
    foreach($dir in @($layout.Control,$layout.Stage,(Join-Path $root 'build'),(Join-Path $root 'installed'))){New-Item -ItemType Directory -Path $dir -Force|Out-Null}
    $exe=Join-Path $root 'installed/Codevalanche.exe'
    [IO.File]::WriteAllText($exe,'synthetic non-executable bytes')
    $birth=[DateTime]::UtcNow.AddMinutes(-2)
    $candidate=@{schema='playlist.candidate-pipeline.v1';profileRoot=$root;source=$Source;exe=$exe;pid=42;startedTicks=$birth.Ticks.ToString()}
    $built=@{status='PASS';identity='rehearsal';profile=$root;source=$Source;exitCode=0;startedUtc=$birth.AddSeconds(1).ToString('o');finishedUtc=$birth.AddSeconds(2).ToString('o')}
    $installed=@{schema='codevalanche-playlist-test-install@1';installed=$true;installIdentity='rehearsal';sourceCommit=$Source;exe=$exe;sha256=(Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant();installerSha256='b'*64;verifiedAt=$birth.AddSeconds(3).ToString('o')}
    $f=@{Layout=$layout;Exe=$exe;Birth=$birth;Candidate=$candidate;Built=$built;Installed=$installed;BuildPath=(Join-Path $root 'build/candidate-state.json');InstallPath=(Join-Path $layout.Control 'test-install.json');CandidatePath=(Join-Path $layout.Control 'candidate-pipeline.json')}
    Put-Json $f.CandidatePath $candidate; Put-Json $f.BuildPath $built; Put-Json $f.InstallPath $installed
    return $f
}
function Invoke-Wait($Fixture){
    $layout=$Fixture.Layout;$repoRoot=$script:Repo;$Exe=$null
    Push-Location -LiteralPath $repoRoot
    try {
        . $script:WaitBlock
        if($Exe -ne $Fixture.Exe){throw 'Owned wait selected other bytes.'}
        return Get-Content -LiteralPath (Join-Path $layout.Stage 'report/candidate-wait.json') -Raw|ConvertFrom-Json
    } finally {Pop-Location}
}
function Refused($Fixture){$failed=$false;try{Invoke-Wait $Fixture|Out-Null}catch{$failed=$true};if(-not $failed){throw 'Unsafe candidate passed.'}}
function Check($Label,[scriptblock]$Case){
    try{& $Case;$script:passed++;Write-Output ('PASS '+$Label)}
    catch{$script:failed++;Write-Output ('FAIL '+$Label+': '+$_.Exception.Message)}
}
$script:passed=0;$script:failed=0
# Only this dedicated test PowerShell process sees the synthetic process table.
$global:PlaylistWaitFixtureProcess=$null
$global:PlaylistWaitFixtureLookups=0
$global:PlaylistWaitFixturePid=42
function global:Get-Process {
    param($Id,$ErrorAction)
    if($Id -ne $global:PlaylistWaitFixturePid){throw 'Lookup did not use the candidate process ID.'}
    $global:PlaylistWaitFixtureLookups++
    if($global:PlaylistWaitFixtureProcess) {
        $item=$global:PlaylistWaitFixtureProcess
        if(-not $item.PSObject.Properties['Handle']){$item|Add-Member NoteProperty Handle ([IntPtr]1)}
        if(-not $item.PSObject.Properties['Disposed']){$item|Add-Member NoteProperty Disposed $false}
        if(-not $item.PSObject.Methods['Refresh']){$item|Add-Member ScriptMethod Refresh {}}
        if(-not $item.PSObject.Methods['Dispose']){$item|Add-Member ScriptMethod Dispose {$this.Disposed=$true}}
    }
    $global:PlaylistWaitFixtureProcess
}
try {
    New-Item -ItemType Directory -Path (Join-Path $script:Repo 'teste') -Force|Out-Null
    Git-Fixture init --quiet
    Set-Content -LiteralPath (Join-Path $script:Repo 'app.txt') -Value 'app-v1'
    Set-Content -LiteralPath (Join-Path $script:Repo 'teste/probe.txt') -Value 'test-v1'
    Git-Fixture add -- .;Git-Fixture commit --quiet -m 'app and test base'
    $source=(Git-Fixture rev-parse HEAD).Trim()
    Set-Content -LiteralPath (Join-Path $script:Repo 'teste/probe.txt') -Value 'test-v2'
    New-Item -ItemType Directory -Path (Join-Path $script:Repo 'tests') | Out-Null
    Set-Content -LiteralPath (Join-Path $script:Repo 'tests/contract.txt') -Value 'unit contract'
    Git-Fixture add -- teste tests;Git-Fixture commit --quiet -m 'test only'
    $testSource=(Git-Fixture rev-parse HEAD).Trim()
    Check 'test-only descendant keeps separate application and test source' {
        $result=Invoke-Wait (New-Fixture 'test-only' $source)
        if($result.source -ne $source -or $result.testSource -ne $testSource){throw 'App and test sources were not kept separate.'}
    }
    Git-Fixture checkout --quiet --detach $source
    Check 'verified candidate ignores an unrelated reused process ID' {
        $f=New-Fixture 'reused' $source
        $global:PlaylistWaitFixtureProcess=[pscustomobject]@{StartTime=$f.Birth.AddMinutes(1);ProcessName='pwsh'}
        $lookups=$global:PlaylistWaitFixtureLookups
        Invoke-Wait $f|Out-Null
        if($global:PlaylistWaitFixtureLookups -ne $lookups){throw 'Ready receipts did not qualify independently of the old PID.'}
    }
    Check 'unverified candidate cannot borrow unrelated process' {
        $f=New-Fixture 'reused-unready' $source;$f.Built.status='RUNNING';Put-Json $f.BuildPath $f.Built
        foreach($other in @(
            [pscustomobject]@{StartTime=$f.Birth.AddSeconds(1);ProcessName='pwsh';Waited=$false},
            [pscustomobject]@{StartTime=$f.Birth;ProcessName='node';Waited=$false}
        )) {
            $other|Add-Member ScriptMethod WaitForExit {param($ms) $this.Waited=$true;return $true}
            $global:PlaylistWaitFixtureProcess=$other
            Refused $f
            if($other.Waited){throw 'Unrelated process was awaited.'}
            if(-not $other.Disposed){throw 'Refused identity leaked its process handle.'}
        }
    }
    Check 'owned live process can publish receipts before bounded wait returns' {
        $f=New-Fixture 'owned-ready' $source
        $completed=$f.Built|ConvertTo-Json -Compress
        $f.Built.status='RUNNING';Put-Json $f.BuildPath $f.Built
        $global:PlaylistWaitFixtureProcess=[pscustomobject]@{StartTime=$f.Birth;ProcessName='powershell';WaitMs=0;Path=$f.BuildPath;Completion=$completed}
        $global:PlaylistWaitFixtureProcess|Add-Member ScriptMethod WaitForExit {param($ms) $this.WaitMs=$ms;[IO.File]::WriteAllText($this.Path,$this.Completion);return $true}
        Invoke-Wait $f|Out-Null
        if($global:PlaylistWaitFixtureProcess.WaitMs -ne 1800000){throw 'Owned process was not awaited.'}
    }
    Check 'owned live process uses exact bounded wait and fails closed on timeout' {
        $f=New-Fixture 'timeout' $source
        $f.Built.status='RUNNING';Put-Json $f.BuildPath $f.Built
        $global:PlaylistWaitFixtureProcess=[pscustomobject]@{StartTime=$f.Birth;ProcessName='pwsh';WaitMs=0}
        $global:PlaylistWaitFixtureProcess|Add-Member ScriptMethod WaitForExit {param($ms) $this.WaitMs=$ms;return $false}
        Refused $f
        if($global:PlaylistWaitFixtureProcess.WaitMs -ne 1800000){throw 'Owned wait is not bounded to 30 minutes.'}
    }
    Check 'pin handle precedes refreshed identity and wait; success disposes it' {
        $f=New-Fixture 'handle-order' $source
        $completed=$f.Built|ConvertTo-Json -Compress
        $f.Built.status='RUNNING';Put-Json $f.BuildPath $f.Built
        $item=[pscustomobject]@{Events=[Collections.Generic.List[string]]::new();Birth=$f.Birth;Path=$f.BuildPath;Completion=$completed}
        $item|Add-Member ScriptProperty Handle {$this.Events.Add('handle');return [IntPtr]1}
        $item|Add-Member ScriptProperty ProcessName {$this.Events.Add('name');return 'pwsh'}
        $item|Add-Member ScriptProperty StartTime {$this.Events.Add('birth');return $this.Birth}
        $item|Add-Member ScriptMethod Refresh {$this.Events.Add('refresh')}
        $item|Add-Member ScriptMethod WaitForExit {param($ms) if($ms -ne 1800000){throw 'Wrong wait bound'};$this.Events.Add('wait');[IO.File]::WriteAllText($this.Path,$this.Completion);return $true}
        $item|Add-Member ScriptMethod Dispose {$this.Events.Add('dispose')}
        $global:PlaylistWaitFixtureProcess=$item
        Invoke-Wait $f|Out-Null
        if(($item.Events -join ',') -ne 'handle,refresh,name,birth,wait,dispose'){throw 'Process lifetime ordering was not handle, refresh, identity, wait, dispose.'}
    }
    Check 'wait exception disposes the pinned process' {
        $f=New-Fixture 'handle-wait-error' $source
        $f.Built.status='RUNNING';Put-Json $f.BuildPath $f.Built
        $item=[pscustomobject]@{StartTime=$f.Birth;ProcessName='pwsh';Disposed=$false}
        $item|Add-Member ScriptMethod WaitForExit {param($ms) throw 'Synthetic wait failure'}
        $global:PlaylistWaitFixtureProcess=$item
        Refused $f
        if(-not $item.Disposed){throw 'Wait exception leaked the process handle.'}
    }
    Check 'failed handle acquisition refuses before identity or wait and disposes' {
        $f=New-Fixture 'handle-open-error' $source
        $completed=$f.Built|ConvertTo-Json -Compress
        $f.Built.status='RUNNING';Put-Json $f.BuildPath $f.Built
        $item=[pscustomobject]@{StartTime=$f.Birth;ProcessName='pwsh';Disposed=$false;Waited=$false;Path=$f.BuildPath;Completion=$completed}
        $item|Add-Member ScriptProperty Handle {throw 'Synthetic handle open refusal'}
        $item|Add-Member ScriptMethod WaitForExit {param($ms) $this.Waited=$true;[IO.File]::WriteAllText($this.Path,$this.Completion);return $true}
        $global:PlaylistWaitFixtureProcess=$item
        Refused $f
        if($item.Waited -or -not $item.Disposed){throw 'Failed handle acquisition did not fail closed and dispose.'}
    }
    Check 'hidden PowerShell child uses a retained native handle through exit' {
        $eventName='Local\cvwait-'+[guid]::NewGuid().ToString('N')
        $release=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,$eventName)
        $child=$null;$native=$null
        try {
            $code='$signal=[Threading.EventWaitHandle]::OpenExisting(''__EVENT__'');try{if(-not $signal.WaitOne(10000)){exit 2}}finally{$signal.Dispose()}'
            $code=$code.Replace('__EVENT__',$eventName)
            $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
            $child=Start-Process -FilePath (Get-Command powershell.exe).Source -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand',$encoded) -WindowStyle Hidden -PassThru
            $f=New-Fixture 'native-handle' $source
            $f.Candidate.pid=$child.Id;$f.Candidate.startedTicks=$child.StartTime.ToUniversalTime().Ticks.ToString()
            Put-Json $f.CandidatePath $f.Candidate
            $f.Built.finishedUtc=[DateTimeOffset]::UtcNow.ToString('o')
            $completed=$f.Built|ConvertTo-Json -Compress
            $f.Built.status='RUNNING';Put-Json $f.BuildPath $f.Built
            $f.Installed.verifiedAt=[DateTimeOffset]::UtcNow.ToString('o');Put-Json $f.InstallPath $f.Installed
            $native=[Diagnostics.Process]::GetProcessById($child.Id)
            $item=[pscustomobject]@{
                Real=$native;Release=$release;Events=[Collections.Generic.List[string]]::new()
                Path=$f.BuildPath;Completion=$completed;Disposed=$false
            }
            $item|Add-Member ScriptProperty Handle {$this.Events.Add('handle');return $this.Real.Handle}
            $item|Add-Member ScriptProperty ProcessName {$this.Events.Add('name');return $this.Real.ProcessName}
            $item|Add-Member ScriptProperty StartTime {$this.Events.Add('birth');return $this.Real.StartTime}
            $item|Add-Member ScriptMethod Refresh {$this.Events.Add('refresh');$this.Real.Refresh()}
            $item|Add-Member ScriptMethod WaitForExit {
                param($ms)
                $this.Events.Add('wait')
                [IO.File]::WriteAllText($this.Path,$this.Completion)
                [void]$this.Release.Set()
                return $this.Real.WaitForExit($ms)
            }
            $item|Add-Member ScriptMethod Dispose {$this.Events.Add('dispose');$this.Disposed=$true;$this.Real.Dispose()}
            $global:PlaylistWaitFixturePid=$child.Id;$global:PlaylistWaitFixtureProcess=$item
            Invoke-Wait $f|Out-Null
            if(($item.Events -join ',') -ne 'handle,refresh,name,birth,wait,dispose' -or -not $item.Disposed){throw 'Native handle lifetime was not retained through the owned wait.'}
            if(-not $child.HasExited -or $child.ExitCode -ne 0){throw 'Hidden child did not exit through the release event.'}
        } finally {
            [void]$release.Set()
            if($child){[void]$child.WaitForExit(10000);$child.Dispose()}
            if($native){$native.Dispose()}
            $release.Dispose()
            $global:PlaylistWaitFixturePid=42
        }
    }
    $global:PlaylistWaitFixtureProcess=$null
    Check 'failed build and hash mismatch fail closed' {
        $f=New-Fixture 'failed' $source;$f.Built.status='FAIL';Put-Json $f.BuildPath $f.Built;Refused $f
        $f=New-Fixture 'hash' $source;[IO.File]::AppendAllText($f.Exe,'different');Refused $f
    }
    Check 'old same-source build cannot stand in for this pipeline' {
        $f=New-Fixture 'old-build' $source;$f.Built.finishedUtc=$f.Birth.AddSeconds(-1).ToString('o');Put-Json $f.BuildPath $f.Built;Refused $f
    }
    Check 'same-source installation predating the build cannot qualify' {
        $f=New-Fixture 'old-install' $source;$f.Installed.verifiedAt=$f.Birth.AddSeconds(1).ToString('o');Put-Json $f.InstallPath $f.Installed;Refused $f
    }
    Check 'source and profile or install path mismatches fail closed' {
        $f=New-Fixture 'profile' $source;$f.Candidate.profileRoot=$scratch;Put-Json $f.CandidatePath $f.Candidate;Refused $f
        $f=New-Fixture 'installed-source' $source;$f.Installed.sourceCommit='b'*40;Put-Json $f.InstallPath $f.Installed;Refused $f
        $f=New-Fixture 'installed-path' $source;$f.Installed.exe=Join-Path $scratch 'Codevalanche.exe';Put-Json $f.InstallPath $f.Installed;Refused $f
    }
    Set-Content -LiteralPath (Join-Path $script:Repo 'app.txt') -Value 'app-v2'
    Git-Fixture add -- app.txt;Git-Fixture commit --quiet -m 'product edit'
    Check 'product delta requires a matching new candidate' {Refused (New-Fixture 'product' $source)}
} finally {
    Remove-Item Function:\Get-Process -ErrorAction SilentlyContinue
    Remove-Variable -Name PlaylistWaitFixtureProcess -Scope Global -ErrorAction SilentlyContinue
    Remove-Variable -Name PlaylistWaitFixtureLookups -Scope Global -ErrorAction SilentlyContinue
    Remove-Variable -Name PlaylistWaitFixturePid -Scope Global -ErrorAction SilentlyContinue
    $verifiedScratch=Assert-PlaylistPlainPath $scratch
    if($verifiedScratch -eq $scratch -and $verifiedScratch.StartsWith($tempBase.TrimEnd('\','/')+'\cvw-',[StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $verifiedScratch -Recurse -Force
    }
}
Write-Output ('Owned candidate contracts: '+$script:passed+' passed, '+$script:failed+' failed.')
if($script:failed){exit 1}
