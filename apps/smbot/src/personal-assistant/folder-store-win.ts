// Native Win32 handles keep each ancestor in place until the operation ends.
// Load Koffi only on Windows. A missing binding or an unsupported volume fails closed.
import { createRequire } from "node:module"
import { parse, toNamespacedPath } from "node:path"

function windows() {
  const ffi = createRequire(import.meta.url)("koffi") as typeof import("koffi")
  const api = ffi.load("kernel32.dll")
  const drive = api.func("uint32_t __stdcall GetDriveTypeW(str16)")
  const volume = api.func("int __stdcall GetVolumeInformationW(str16, void *, uint32_t, void *, void *, void *, _Out_ void *, uint32_t)")
  const open = api.func("void * __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)")
  const info = api.func("int __stdcall GetFileInformationByHandle(void *, _Out_ void *)")
  const basic = api.func("int __stdcall GetFileInformationByHandleEx(void *, int, _Out_ void *, uint32_t)")
  const change = api.func("int __stdcall SetFileInformationByHandle(void *, int, void *, uint32_t)")
  const close = api.func("int __stdcall CloseHandle(void *)")
  const mutex = api.func("void * __stdcall CreateMutexW(void *, int, str16)")
  const wait = api.func("uint32_t __stdcall WaitForSingleObject(void *, uint32_t)")
  const release = api.func("int __stdcall ReleaseMutex(void *)")
  const pointerSize = ffi.sizeof("void *")
  const invalid = (1n << BigInt(8 * pointerSize)) - 1n
  return {
    // Coordinate a local operator in another Windows session with each whole
    // storage operation. Never wait on the server's event loop.
    acquire(index: string) {
      const handle = mutex(null, 0, "Global\\SMBot.Folder." + index)
      if (!handle) throw Error()
      const result = wait(handle, 0)
      if (result !== 0) {
        if (result === 0x80) release(handle) // WAIT_ABANDONED also transfers ownership.
        close(handle)
        throw Error()
      }
      return () => { release(handle); close(handle) }
    },
    checkVolume(path: string) {
      const root = parse(path).root
      const name = Buffer.alloc(128)
      if (!/^[A-Za-z]:\\$/.test(root) || drive(root) !== 3 ||
          !volume(root, null, 0, null, null, null, name, name.length / 2) ||
          name.toString("utf16le").split("\0")[0] !== "NTFS") throw Error()
    },
    pin(path: string, directory: boolean, move: boolean, database = false) {
      // OPEN_EXISTING | OPEN_REPARSE_POINT | BACKUP_SEMANTICS. No sharing
      // deletion, and for a file no sharing writes. A busy original is left intact.
      const file = open(toNamespacedPath(path), 0x81 + (move ? 0x10000 : 0), // READ_ATTRIBUTES + LIST_DIRECTORY/READ_DATA
        directory || database ? 3 : 1, null, 3, 0x02200000, null)
      if (!file || BigInt.asUintN(pointerSize * 8, ffi.address(file)) === invalid) throw Error()
      const data = Buffer.alloc(52) // BY_HANDLE_FILE_INFORMATION
      const times = Buffer.alloc(40) // FILE_BASIC_INFO
      if (!info(file, data) || !basic(file, 0, times, times.length) || (data.readUInt32LE(0) & 0x400) !== 0 ||
          !!(data.readUInt32LE(0) & 0x10) !== directory || (!directory && data.readUInt32LE(40) !== 1)) {
        close(file)
        throw Error()
      }
      return {
        // Older Node versions can report birthtime as Windows ctime.
        changed: times.readBigInt64LE(24),
        inode: (BigInt(data.readUInt32LE(44)) << 32n) | BigInt(data.readUInt32LE(48)),
        release() { close(file) },
        removeFile() {
          // FileDispositionInfo targets the verified handle even if a path changes.
          if (directory || !move || !change(file, 4, Buffer.from([1]), 1)) throw Error()
        },
        rename(destination: string) {
          // FileRenameInfo with ReplaceIfExists=FALSE and a fully qualified
          // destination. Rename the verified object, not a second path lookup.
          destination = toNamespacedPath(destination)
          const size = Buffer.byteLength(destination, "utf16le")
          const offset = 2 * pointerSize + 4
          const record = Buffer.alloc(offset + size + 2)
          record.writeUInt32LE(size, offset - 4)
          record.write(destination, offset, size, "utf16le")
          if (!move || !change(file, 3, record, record.length)) throw Error()
        },
      }
    },
  }
}

let bindings: ReturnType<typeof windows> | undefined
export function winFiles() {
  if (process.platform === "win32") return bindings ??= windows()
}
