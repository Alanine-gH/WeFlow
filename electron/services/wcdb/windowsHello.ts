/**
 * 开源系统生物识别 / Windows Hello 验证模块
 * 替代闭源 wcdb_api.dll 中的 VerifyUser，无上游依赖、无过期限制。
 *
 * @author Alanine-KongShuo
 */
import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

function escapePsSingleQuoted(input: string): string {
  return String(input || '').replace(/'/g, "''")
}

export async function verifySystemUser(message: string): Promise<{ success: boolean; error?: string }> {
  const promptText = String(message || '请验证您的身份以解锁 WeFlow').trim() || '请验证您的身份以解锁 WeFlow'

  if (process.platform === 'win32') {
    const safeMsg = escapePsSingleQuoted(promptText)
    const script = [
      'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
      '[void][Windows.Security.Credentials.UI.UserConsentVerifier, Windows.Security.Credentials.UI, ContentType=WindowsRuntime]',
      "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
      '$availOp = [Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()',
      '$availTask = $asTaskGeneric.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerifierAvailability]).Invoke($null, @($availOp))',
      '$availTask.Wait()',
      '$avail = [string]$availTask.Result',
      "if ($avail -ne 'Available') { Write-Output ('UNAVAILABLE:' + $avail); exit 0 }",
      `$verifyOp = [Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync('${safeMsg}')`,
      '$verifyTask = $asTaskGeneric.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerificationResult]).Invoke($null, @($verifyOp))',
      '$verifyTask.Wait()',
      "Write-Output ('RESULT:' + [string]$verifyTask.Result)"
    ].join('; ')

    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
        { timeout: 60_000, windowsHide: true }
      )
      const output = String(stdout || '').trim()
      if (output.includes('RESULT:Verified')) {
        return { success: true }
      }
      if (output.includes('RESULT:Canceled')) {
        return { success: false, error: '用户已取消 Windows Hello 验证' }
      }
      if (output.includes('UNAVAILABLE:')) {
        const reason = output.split('UNAVAILABLE:')[1]?.trim() || 'NotAvailable'
        return { success: false, error: `Windows Hello 不可用 (${reason})` }
      }
      return { success: false, error: `Windows Hello 验证未通过 (${output || 'Unknown'})` }
    } catch (err) {
      return { success: false, error: `Windows Hello 调用失败: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  if (process.platform === 'darwin') {
    try {
      const electron = require('electron')
      const systemPreferences = electron?.systemPreferences
      if (systemPreferences && typeof systemPreferences.promptTouchID === 'function') {
        await systemPreferences.promptTouchID(promptText)
        return { success: true }
      }
      return { success: false, error: '当前环境不支持 Touch ID' }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  return { success: false, error: '当前操作系统不支持生物识别验证' }
}
