export function triggerDownload(bytes: Uint8Array, fileName: string): void {
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: isIOS ? 'application/octet-stream' : 'application/pdf' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

// Letters, digits and marks of any script stay (\w is ASCII only, and an NFD accent is a mark of its own); path
// separators, quotes and other punctuation go. A value that isn't a string is read as one, as escape reads it
export const safeName = (text: string): string =>
  String(text).trim().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}\p{M}_-]/gu, '')
