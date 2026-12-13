$ErrorActionPreference='Stop'
$homeDir=if($env:DSH_HOME){$env:DSH_HOME}else{Join-Path $HOME '.dsh'}
$profileDir=Join-Path $homeDir 'profiles/desktop'
$manifest=Join-Path $profileDir 'package.json'
$pkg=Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json
$name='dsh-only-decide'
$link=Join-Path $profileDir "node_modules/$name"
if(!(Test-Path $link)){New-Item -ItemType Junction -Path $link -Target $PSScriptRoot | Out-Null}
if((Get-Item $link).Target -ne $PSScriptRoot){throw "Conflicting plugin link: $link"}
if($pkg.dsh.profile.bundles -notcontains $name){
 Copy-Item -LiteralPath $manifest -Destination "$manifest.only-decide-$(Get-Date -Format yyyyMMddHHmmss).bak"
 $pkg.dsh.profile.bundles+=@($name)
 if(!$pkg.dependencies){$pkg | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{})}
 $pkg.dependencies | Add-Member -NotePropertyName $name -NotePropertyValue ('link:'+$PSScriptRoot.Replace('\','/')) -Force
 [IO.File]::WriteAllText($manifest,($pkg | ConvertTo-Json -Depth 32),[Text.UTF8Encoding]::new($false))
}
Write-Output "Only Decide linked. Restart DeepSeek Harness."
