function Invoke-PlanScenario {
    param($Context)

    function Open-P29YourAis {
        Use-Control 'Settings' 'Button' 'p29-settings-not-observed'
        Use-Control 'Your AIs' 'Button' 'p29-your-ais-not-observed'
    }

    function Find-P29CodexRowName {
        foreach ($row in [InstallerBench.GuestUi]::Rows((Get-AppWindow))) {
            $fields = $row -split "`t", 5
            # WebView UIA can concatenate the version directly onto the ListItem's name.
            if ($fields[0] -eq 'ControlType.ListItem' -and $fields[2] -cmatch '^Codex CLI(?=$|\W|v\d)') {
                return $fields[2]
            }
        }
    }

    function Get-P29FavoriteMenuOptions($Menu) {
        if (!$Menu) { return }
        $scope = [Windows.Automation.TreeScope]::Descendants
        $textType = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty,
            [Windows.Automation.ControlType]::Text)
        foreach ($node in $Menu.FindAll($scope, [Windows.Automation.Condition]::TrueCondition)) {
            try {
                $info = $node.Current
                $kind = $info.ControlType.ProgrammaticName -replace '^ControlType\.', ''
                if ($info.IsOffscreen -or $kind -notin @('MenuItem', 'RadioButton', 'ListItem', 'Group', 'Pane', 'Custom')) { continue }
                $text = @(foreach ($child in $node.FindAll($scope, $textType)) {
                    if (!$child.Current.IsOffscreen -and $child.Current.Name) { $child.Current.Name }
                })
                [pscustomobject]@{ kind = $kind; name = $info.Name; text = $text; node = $node }
            } catch [Windows.Automation.ElementNotAvailableException] {
                # The catalog can repaint while UI Automation walks it.
            }
        }
    }

    function Find-P29ModelOptions($Menu, [string]$ModelId, [string]$SourceLabel) {
        $label = [regex]::Escape($ModelId) + '(?: \(local\))?'
        $dot = [char]0x00B7
        $source = [regex]::Escape($SourceLabel) + "(?:\s*$dot\s*.+)?"
        $labelOnly = "^$label$"
        $sourceOnly = "^$source$"
        $itemKinds = @('MenuItem', 'RadioButton', 'ListItem')
        $scope = [Windows.Automation.TreeScope]::Descendants
        $options = @(Get-P29FavoriteMenuOptions $Menu)
        $localSource = "^Local $dot .+$"
        $rowNodes = @(foreach ($option in $options) {
            if ($option.kind -in $itemKinds -or
                (@($option.text -cmatch $localSource).Count -eq 1 -and
                    @($option.text -cnotmatch "$localSource|^Unavailable$|^Saved$").Count -eq 1)) { $option.node }
        })
        foreach ($option in $options) {
            $isItem = $option.kind -in $itemKinds
            if (!($isItem -and $option.name -cmatch "^$label\s*$source$")) {
                $labels = @($option.text -cmatch $labelOnly)
                $sources = @($option.text -cmatch $sourceOnly)
                if (!$labels.Count -or !$sources.Count) { continue }
                # A read-only row has no item role. Its text must describe only one option.
                if (!$isItem -and ($labels.Count -ne 1 -or $sources.Count -ne 1 -or
                    ($option.text -cnotmatch "$labelOnly|$sourceOnly|^Unavailable$"))) { continue }
            }
            # UIA can aggregate a nested option's name and text on a wrapper.
            # Respect item roles and complete local rows exposed as generic controls.
            try {
                $nestedRow = $option.node.FindAll($scope, [Windows.Automation.Condition]::TrueCondition) |
                    Where-Object { $rowNodes -contains $_ } |
                    Select-Object -First 1
                if (!$nestedRow) { $option | Select-Object kind, name, text }
            } catch [Windows.Automation.ElementNotAvailableException] {}
        }
    }

    function Get-P29MenuRawTree($Node, [string]$Path = '0') {
        $walker = [Windows.Automation.TreeWalker]::RawViewWalker
        try {
            $info = $Node.Current
            [pscustomobject]@{
                path = $Path; kind = $info.ControlType.ProgrammaticName -replace '^ControlType\.', ''
                name = $info.Name; offscreen = $info.IsOffscreen; enabled = $info.IsEnabled
            }
            $index = 0
            for ($child = $walker.GetFirstChild($Node); $child; $child = $walker.GetNextSibling($child)) {
                Get-P29MenuRawTree $child "$Path.$index"
                $index++
            }
        } catch [Windows.Automation.ElementNotAvailableException] {}
    }

    function Get-P29VisibleControls($Root, $ControlType, [string]$NamePattern) {
        $condition = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty, $ControlType)
        try {
            foreach ($node in $Root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)) {
                try {
                    $info = $node.Current
                    if (!$info.IsOffscreen -and $info.IsEnabled -and $info.Name -cmatch $NamePattern) { $node }
                } catch [Windows.Automation.ElementNotAvailableException] {}
            }
        } catch [Windows.Automation.ElementNotAvailableException] {}
    }

    function Get-P29FavoriteMenuSearchPairs {
        $window = Get-AppWindow
        if ($window -eq [IntPtr]::Zero) { return }
        $root = [Windows.Automation.AutomationElement]::FromHandle($window)
        $menuType = [Windows.Automation.ControlType]::Menu
        $editType = [Windows.Automation.ControlType]::Edit
        $searchName = "^Search models$([char]0x2026)$"
        # Radix names the open menu from its trigger; the explicit label is
        # also accepted when exposed by the UI Automation provider.
        foreach ($menu in Get-P29VisibleControls $root $menuType '^(Add a model|Choose a favorite model)$') {
            foreach ($search in Get-P29VisibleControls $menu $editType $searchName) {
                [pscustomobject]@{ Menu = $menu; Search = $search }
            }
        }
    }

    function Find-P29FavoriteMenuSearch {
        $pairs = @(Get-P29FavoriteMenuSearchPairs)
        if ($pairs.Count -eq 1) { $pairs[0] }
    }

    function Open-P29ModelSearch([string]$Query) {
        $trigger = Wait-Observation { Find-Control 'Add a model' 'Button' }
        if ($null -eq $trigger) {
            Save-Screen 'p29-model-picker-blocked'
            Stop-Step 'p29-model-picker-not-observed' 'The favorite model catalog trigger was not visible.'
        }
        if (Get-P29FavoriteMenuSearchPairs) {
            Save-Screen 'p29-model-menu-already-open'
            Stop-Step 'p29-model-menu-already-open' 'A favorite model menu was visible before opening the Add a model trigger.'
        }
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $trigger)
        $picker = Wait-Observation { Find-P29FavoriteMenuSearch } 3
        if (!$picker -and !(Get-P29FavoriteMenuSearchPairs)) {
            $trigger.SetFocus()
            [Windows.Forms.SendKeys]::SendWait('{DOWN}')
            $picker = Wait-Observation { Find-P29FavoriteMenuSearch } 5
        }
        if (!$picker) {
            Save-Screen 'p29-model-menu-blocked'
            Stop-Step 'p29-model-menu-not-observed' 'UI Automation did not expose exactly one favorite menu with its own search field.'
        }
        [InstallerBench.GuestUi]::PasteDraft((Get-AppWindow), $picker.Search, $Query)
        $active = Wait-Observation {
            $current = Find-P29FavoriteMenuSearch
            if ($current -and $picker.Menu.Equals($current.Menu) -and
                [InstallerBench.GuestUi]::Value($current.Search) -ceq $Query) { $current }
        } 5
        if (!$active) {
            Save-Screen 'p29-model-search-blocked'
            Stop-Step 'p29-model-search-value-missing' 'The search term did not reach the model catalog.'
        }
        $active.Menu
    }

    function Close-P29ModelSearch {
        [Windows.Forms.SendKeys]::SendWait('{ESC}')
        if (!(Wait-Observation { !(Get-P29FavoriteMenuSearchPairs) } 5)) {
            Save-Screen 'p29-model-search-close-blocked'
            Stop-Step 'p29-model-search-still-open' 'The previous model catalog search did not close.'
        }
    }

    $marker = 'p29fixture' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
    $fixtures = @(
        @{ name = 'lmstudio'; port = 1234; id = "$marker-a"; source = 'Local LM Studio'; request = 'GET /v1/models' },
        @{ name = 'ollama'; port = 11434; id = "${marker}-b:latest"; source = 'Local Ollama'; request = 'GET /api/tags' }
    )
    $jobs = @()
    $observed = [ordered]@{ version = $Context.Version; marker = $marker }

    try {
        Begin-Step 'p29-offline-preflight' -OutsideApp
        $ports = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
            Where-Object { $_.Port -in @(1234, 11434) } | ForEach-Object { $_.ToString() })
        Save-Json 'p29-offline-listeners.json' @{ listeners = $ports }
        if ($ports.Count) { Stop-Step 'p29-fixture-port-in-use' 'A standard provider port has a listener before the fixture.' }
        End-Step 'Both standard provider ports are idle.'

        Begin-Step 'p29-update-origin'
        Open-P29YourAis
        Use-Control 'AI apps on this PC' 'Button' 'p29-pc-apps-not-observed'
        $codex = Wait-Observation { Find-P29CodexRowName }
        Save-Screen 'p29-update-origin'
        if (!$codex) { Stop-Step 'p29-codex-row-not-observed' 'The offline inventory did not expose the Codex CLI row.' }
        $observed.updateOrigin = $codex.Contains('Update source: Codevalanche app releases')
        End-Step "Bundled Codex update source visible: $($observed.updateOrigin)."

        Begin-Step 'p29-no-servers'
        $observed.offlineCatalog = [ordered]@{}
        foreach ($fixture in $fixtures) {
            $menu = Open-P29ModelSearch $fixture.source
            $sourceLabel = $fixture.source -replace '^Local ', "Local $([char]0x00B7) "
            $sourcePattern = [regex]::Escape($sourceLabel)
            $catalogState = Wait-Observation {
                $textType = [Windows.Automation.ControlType]::Text
                if (Get-P29VisibleControls $menu $textType $sourcePattern) { return 'provider-model-visible' }
                if (Get-P29FavoriteMenuOptions $menu | Where-Object { $_.name -cmatch $sourcePattern }) { return 'provider-model-visible' }
                if (Get-P29VisibleControls $menu $textType '^No models found\.$') { return 'empty' }
            }
            $observed.offlineCatalog[$fixture.name] = $catalogState
            Save-Screen "p29-no-server-$($fixture.name)"
            Save-Json "p29-no-server-options-$($fixture.name).json" @{
                menuObserved = [bool]$menu
                menuName = $menu.Current.Name
                options = @(Get-P29FavoriteMenuOptions $menu | Select-Object kind, name, text)
                rawTree = @(Get-P29MenuRawTree $menu)
            }
            if ($catalogState -ne 'empty') {
                Save-Json 'p29-observation.json' $observed
                if ($catalogState -eq 'provider-model-visible') {
                    Stop-Step 'p29-offline-provider-model-observed' "A model attributed to $sourceLabel was visible without a server." -AppFailure
                }
                Stop-Step 'p29-no-server-ui-unobserved' "The search for $sourceLabel did not expose its result or empty state."
            }
            if ($fixture.name -ne $fixtures[-1].name) { Close-P29ModelSearch }
        }
        End-Step 'The catalog showed no models from either provider while both servers were stopped.'

        Begin-Step 'p29-start-loopback-fixtures' -OutsideApp
        foreach ($fixture in $fixtures) {
            $fixture.log = Join-Path $Context.WorkDirectory "p29-$($fixture.name)-requests.log"
            $fixture.ready = Join-Path $Context.WorkDirectory "p29-$($fixture.name).ready"
            $jobs += Start-Job -ArgumentList $fixture.port,$fixture.id,$fixture.name,$fixture.request,$fixture.log,$fixture.ready -ScriptBlock {
                param($Port, $ModelId, $Provider, $CatalogRequest, $LogPath, $ReadyPath)
                $ErrorActionPreference = 'Stop'
                $encoding = [Text.UTF8Encoding]::new($false)
                $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
                $listener.Start()
                try {
                    [IO.File]::WriteAllText($ReadyPath, 'ready', $encoding)
                    while ($true) {
                        if (!$listener.Pending()) {
                            Start-Sleep -Milliseconds 50
                            continue
                        }
                        $client = $listener.AcceptTcpClient()
                        try {
                            $client.ReceiveTimeout = 2000
                            $client.SendTimeout = 2000
                            $stream = $client.GetStream()
                            $reader = [IO.StreamReader]::new($stream)
                            $request = $reader.ReadLine()
                            if ($request -notmatch '^(GET|POST) (\S+) HTTP/1\.[01]$') { continue }
                            $method = $matches[1]
                            $path = $matches[2]
                            while ($reader.ReadLine()) { }
                            [IO.File]::AppendAllText($LogPath, "$method $path`r`n", $encoding)
                            $status = '200 OK'
                            $body = if ("$method $path" -eq $CatalogRequest) {
                                if ($Provider -eq 'ollama') { @{ models = @(@{ name = $ModelId; model = $ModelId }) } }
                                else { @{ object = 'list'; data = @(@{ id = $ModelId; object = 'model' }) } }
                            } elseif ($Provider -eq 'lmstudio' -and "$method $path" -eq 'GET /api/v0/models') {
                                @{ data = @(@{ id = $ModelId; state = 'loaded'; loaded_context_length = 4096 }) }
                            } else {
                                $status = '404 Not Found'
                                @{ error = 'fixture route unavailable' }
                            }
                            $json = $body | ConvertTo-Json -Compress -Depth 5
                            $bytes = $encoding.GetBytes($json)
                            $header = "HTTP/1.1 $status`r`nContent-Type: application/json`r`nContent-Length: $($bytes.Length)`r`nConnection: close`r`n`r`n"
                            $wire = $encoding.GetBytes($header)
                            $stream.Write($wire, 0, $wire.Length)
                            $stream.Write($bytes, 0, $bytes.Length)
                        } catch [IO.IOException] {
                            # An app probe can cancel or close its own socket.
                        } finally { $client.Dispose() }
                    }
                } finally { $listener.Stop() }
            }
        }
        foreach ($fixture in $fixtures) {
            if (!(Wait-Observation { Test-Path -LiteralPath $fixture.ready } 15)) {
                Save-Json 'p29-fixture-jobs.json' @($jobs | Select-Object Id,State,HasMoreData)
                Stop-Step 'p29-fixture-start-failed' "The fixture did not bind IPv4 loopback port $($fixture.port)."
            }
        }
        End-Step 'Both synthetic HTTP fixtures are listening on IPv4 loopback.'

        Begin-Step 'p29-standard-endpoint-discovery'
        Restart-PlanApp $Context | Out-Null
        Open-P29YourAis
        $observed.discovered = [ordered]@{}
        foreach ($fixture in $fixtures) {
            # The favorites search matches all words within one option, including its source.
            $query = "$($fixture.id) $($fixture.source)"
            $menu = Open-P29ModelSearch $query
            $sourceLabel = $fixture.source -replace '^Local ', "Local $([char]0x00B7) "
            $selection = @{ options = @() }
            $null = Wait-Observation {
                $selection.options = @(Find-P29ModelOptions $menu $fixture.id $sourceLabel)
                $selection.options.Count -eq 1
            } 12
            $count = $selection.options.Count
            $status = if ($count -eq 1) { 'matched' } elseif ($count -gt 1) { 'ambiguous' } else { 'missing' }
            $observed.discovered[$fixture.name] = @{
                query = $query; visible = $count -eq 1; status = $status; matchCount = $count
                option = if ($count -eq 1) { $selection.options[0] }
            }
            Save-Screen "p29-standard-endpoint-$($fixture.name)"
            Save-Json "p29-standard-endpoint-options-$($fixture.name).json" @{
                menuName = $menu.Current.Name
                options = @(Get-P29FavoriteMenuOptions $menu | Select-Object kind, name, text)
                rawTree = @(Get-P29MenuRawTree $menu)
            }
            if ($fixture.name -ne $fixtures[-1].name) { Close-P29ModelSearch }
        }
        $requests = [ordered]@{}
        foreach ($fixture in $fixtures) {
            $requests[$fixture.name] = @(Get-Content -LiteralPath $fixture.log -ErrorAction SilentlyContinue)
        }
        Save-Json 'p29-loopback-requests.json' $requests
        Save-Json 'p29-observation.json' $observed

        if (@($jobs | Where-Object State -ne 'Running').Count) {
            Stop-Step 'p29-fixture-exited' 'A loopback fixture exited before the discovery assertion.'
        }
        $ambiguous = @($fixtures | Where-Object { $observed.discovered[$_.name].status -eq 'ambiguous' })
        if ($ambiguous.Count) {
            Stop-Step 'p29-model-option-ambiguous' "UI Automation exposed multiple matching options for $($ambiguous.name -join ', '). See the captured menu trees."
        }
        $missing = @($fixtures | Where-Object {
            !$observed.discovered[$_.name].visible -or $requests[$_.name] -notcontains $_.request
        })
        if (!$observed.updateOrigin -or $missing.Count) {
            Stop-Step 'p29-origin-or-discovery-missing' 'See p29-observation.json, the loopback requests and the UI captures.' -AppFailure
        }
        End-Step 'The app showed the bundled update source and discovered both synthetic models on standard ports.'
    } finally {
        foreach ($job in $jobs) {
            Stop-Job -Job $job -ErrorAction SilentlyContinue
            Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
        }
    }
}
