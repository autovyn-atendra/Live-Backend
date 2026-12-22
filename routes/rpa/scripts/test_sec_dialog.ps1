Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$root = [System.Windows.Automation.AutomationElement]::RootElement
$nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, 'Windows Security')
$win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $nameCond)

if ($win) {
    Write-Host "Found Windows Security element!"
    $editCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
    $edits = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
    Write-Host "Total Edit boxes found: $($edits.Count)"
    for ($i = 0; $i -lt $edits.Count; $i++) {
        $name = $edits[$i].Current.Name
        $autoId = $edits[$i].Current.AutomationId
        Write-Host "Edit[$i] -> Name: '$name' | AutomationId: '$autoId'"
    }

    $chkCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::CheckBox)
    $chk = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $chkCond)
    if ($chk) {
        $chkName = $chk.Current.Name
        Write-Host "Checkbox -> Name: '$chkName'"
    }
} else {
    Write-Host "Windows Security element not found via root."
}

