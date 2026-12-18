/**
 * Daemon 接入证书的单元测试：DER 编码器、自签签发、公钥指纹、落盘记录 v2 与续期。
 * 私钥用 fixtures/tls 里的合成密钥（不是真实凭据），全部落在临时目录；不启动任何外部命令。
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, X509Certificate } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { checkServerIdentity, type PeerCertificate } from "node:tls"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  ACP_DAEMON_TLS_FILE, DAEMON_TLS_RENEW_BEFORE_DAYS, DAEMON_TLS_VALIDITY_DAYS, applyTlsMaterial, issueSelfSigned,
  loadDaemonTls, loadOrCreateDaemonTls, normalizeTlsNames, publicKeyFingerprint, renewDaemonTls, splitTlsNames, tlsDaysLeft,
  tlsRenewalDue, type DaemonTlsMaterial,
} from "../src/agent/acp/daemon-tls.js"
import {
  canonicalIpv6, der, derBitString, derBoolean, derExplicit, derIa5String, derImplicit, derInteger, derNull, derOctetString,
  derOid, derSequence, derTime, ipv4Bytes, ipv6Bytes, selfSignedCertificate,
} from "../src/agent/acp/x509-self-signed.js"
import { plainProtector } from "./fixtures/daemon-harness.js"

const FIXTURES = path.dirname(fileURLToPath(import.meta.url))
const KEY = readFileSync(path.join(FIXTURES, "fixtures", "tls", "server-key.pem"), "utf8")
const NOW = new Date("2026-12-18T08:00:00.000Z")
const DAY = 86_400_000

/** 注入的密钥生成：直接复用夹具密钥，避免每个用例都做一次真正的 RSA 生成。 */
function injectedKeys(): { privateKey: string; publicKey: string } {
  return { privateKey: KEY, publicKey: createPublicKey(createPrivateKey(KEY)).export({ type: "spki", format: "pem" }).toString() }
}

let root = ""
beforeAll(() => { root = mkdtempSync(path.join(os.tmpdir(), "acp-daemon-tls-")) })
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

let counter = 0
function configDir(): string {
  counter += 1
  const dir = path.join(root, `case-${counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function readRecord(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(dir, ACP_DAEMON_TLS_FILE), "utf8")) as Record<string, unknown>
}

/** Node 的标准主机名校验只读证书的 subjectaltname：用这个字段拼一个最小对象。 */
function identityError(host: string, cert: X509Certificate): NodeJS.ErrnoException | undefined {
  return checkServerIdentity(host, { subjectaltname: cert.subjectAltName ?? "", subject: { CN: "" } } as unknown as PeerCertificate)
}

function sanSet(cert: X509Certificate): Set<string> {
  return new Set((cert.subjectAltName ?? "").split(", ").filter(Boolean))
}

describe("DER 编码器", () => {
  it("短长度与 0x81/0x82 长长度：2048 位 RSA 的 SPKI 这类两百多字节的内容会被正确编码", () => {
    expect(der(0x02, Buffer.from([0x2a]))).toEqual(Buffer.from([0x02, 0x01, 0x2a]))
    const short = der(0x04, Buffer.alloc(127))
    expect(short.subarray(0, 2)).toEqual(Buffer.from([0x04, 0x7f]))
    const long = der(0x04, Buffer.alloc(200))
    expect(long.subarray(0, 3)).toEqual(Buffer.from([0x04, 0x81, 0xc8]))
    const longer = der(0x04, Buffer.alloc(300))
    expect(longer.subarray(0, 4)).toEqual(Buffer.from([0x04, 0x82, 0x01, 0x2c]))
    expect(longer).toHaveLength(304)
  })

  it("INTEGER 去掉多余前导 0x00，最高位为 1 时补 0x00 保证正数", () => {
    expect(derInteger(Buffer.from([0x7f]))).toEqual(Buffer.from([0x02, 0x01, 0x7f]))
    expect(derInteger(Buffer.from([0x00, 0x00, 0x01]))).toEqual(Buffer.from([0x02, 0x01, 0x01]))
    expect(derInteger(Buffer.from([0x00, 0x80]))).toEqual(Buffer.from([0x02, 0x02, 0x00, 0x80]))
    expect(derInteger(Buffer.from([0x80]))).toEqual(Buffer.from([0x02, 0x02, 0x00, 0x80]))
    expect(derInteger(2)).toEqual(Buffer.from([0x02, 0x01, 0x02]))
    expect(derInteger(0)).toEqual(Buffer.from([0x02, 0x01, 0x00]))
    expect(() => derInteger(1.5)).toThrow("DER INTEGER 必须是非负整数")
    expect(() => derInteger(Buffer.alloc(0))).toThrow("DER INTEGER 不能为空")
  })

  it("BIT STRING 带未用位数；空内容只能是 0 位", () => {
    // keyUsage 的 7 位有效位：digitalSignature|keyEncipherment|keyCertSign|cRLSign。
    expect(derBitString(Buffer.from([0xa6]), 1)).toEqual(Buffer.from([0x03, 0x02, 0x01, 0xa6]))
    expect(derBitString(Buffer.alloc(0))).toEqual(Buffer.from([0x03, 0x01, 0x00]))
    expect(() => derBitString(Buffer.from([0x00]), 8)).toThrow("DER BIT STRING 未用位数无效")
    expect(() => derBitString(Buffer.alloc(0), 1)).toThrow("DER BIT STRING 为空时不能有未用位")
  })

  it("显式与隐式上下文标签：EXPLICIT 里是完整 TLV，IMPLICIT 直接替换内容", () => {
    expect(derExplicit(0, derInteger(2))).toEqual(Buffer.from([0xa0, 0x03, 0x02, 0x01, 0x02]))
    expect(derImplicit(2, Buffer.from("a", "ascii"))).toEqual(Buffer.from([0x82, 0x01, 0x61]))
    expect(derImplicit(7, Buffer.from([127, 0, 0, 1]))).toEqual(Buffer.from([0x87, 0x04, 0x7f, 0x00, 0x00, 0x01]))
    expect(derIa5String("dns:example")).toEqual(Buffer.concat([Buffer.from([0x16, 0x0b]), Buffer.from("dns:example", "ascii")]))
    // "ascii" 编码会把非 ASCII 字符截成低 7 位：宁可签发失败，也不能在证书里留下来路不明的名字。
    for (const bad of ["例子.测试", "café.example", "a\tb", "a\nb", "a\x7fb", "a\u00a0b"]) {
      expect(() => derIa5String(bad), JSON.stringify(bad)).toThrow("IA5String 只能有可打印的 ASCII 字符")
    }
    expect(derIa5String(" ~ ")).toEqual(Buffer.concat([Buffer.from([0x16, 0x03]), Buffer.from(" ~ ", "ascii")]))
    expect(derSequence(derNull(), derBoolean(true))).toEqual(Buffer.from([0x30, 0x05, 0x05, 0x00, 0x01, 0x01, 0xff]))
    expect(derOctetString(Buffer.from([1]))).toEqual(Buffer.from([0x04, 0x01, 0x01]))
  })

  it("时间：1950–2049 用 UTCTime，2050 起用 GeneralizedTime", () => {
    expect(derTime(new Date("2026-12-17T00:00:00Z"))).toEqual(
      Buffer.concat([Buffer.from([0x17, 0x0d]), Buffer.from("261217000000Z", "ascii")]),
    )
    expect(derTime(new Date("2050-01-02T03:04:05Z"))).toEqual(
      Buffer.concat([Buffer.from([0x18, 0x0f]), Buffer.from("20500102030405Z", "ascii")]),
    )
  })

  it("对象标识符：首字节 40*arc1+arc2，其余按 base-128", () => {
    expect(derOid("2.5.4.3")).toEqual(Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]))
    expect(derOid("1.2.840.113549.1.1.11"))
      .toEqual(Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]))
    expect(derOid("1.3.6.1.5.5.7.3.1")).toEqual(Buffer.from([0x06, 0x08, 0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01]))
    for (const bad of ["", "1", "3.5.1", "1.40.1", "1.2.x"]) expect(() => derOid(bad), bad).toThrow("DER OID 无效")
  })
})

describe("IP 地址解析", () => {
  it("IPv4 恰好 4 字节；不允许前导 0 或越界", () => {
    expect(ipv4Bytes("10.0.0.5")).toEqual(Buffer.from([10, 0, 0, 5]))
    expect(ipv4Bytes("255.255.255.255")).toEqual(Buffer.from([255, 255, 255, 255]))
    expect(ipv4Bytes("256.0.0.1")).toBeNull()
    expect(ipv4Bytes("01.2.3.4")).toBeNull()
    expect(ipv4Bytes("1.2.3")).toBeNull()
  })

  it("IPv6 展开成 16 字节：:: 压缩、结尾 IPv4、非法写法", () => {
    expect(ipv6Bytes("2001:db8::5")?.toString("hex")).toBe("20010db8000000000000000000000005")
    expect(ipv6Bytes("[::1]")?.toString("hex")).toBe("00000000000000000000000000000001")
    expect(ipv6Bytes("::")?.toString("hex")).toBe("0".repeat(32))
    expect(ipv6Bytes("::ffff:192.168.1.1")?.toString("hex")).toBe("00000000000000000000ffffc0a80101")
    expect(ipv6Bytes("1:2:3:4:5:6:7:8")?.toString("hex")).toBe("00010002000300040005000600070008")
    // 不压缩、以 IPv4 结尾的写法：点分 IPv4 占两组，按段数会误判成少一组。
    expect(ipv6Bytes("1:2:3:4:5:6:1.2.3.4")?.toString("hex")).toBe("00010002000300040005000601020304")
    expect(ipv6Bytes("1:2:3:4::1.2.3.4")?.toString("hex")).toBe("00010002000300040000000001020304")
    expect(ipv6Bytes("::1.2.3.4")?.toString("hex")).toBe("00000000000000000000000001020304")
    for (const bad of [
      "1::2::3", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "12345::1", "1:2:3:4:5:6:7:8::", "1.2.3.4:5::", "fe80::1%eth0", "",
      // IPv4 占两组：这几种写法都超过 8 组。
      "1:2:3:4:5:6:7:1.2.3.4", "1:2:3:4:5:6:7::1.2.3.4", "1:2:3:4:5:6:1.2.3.400",
      // IPv4 只能出现在末尾。
      "1:2:3:4:5:1.2.3.4:7", "1:2:3:4:5:6::1.2.3.4:7",
    ]) {
      expect(ipv6Bytes(bad), bad).toBeNull()
    }
  })

  it("规范文本形式：小写、最长连续零段压缩成 ::", () => {
    expect(canonicalIpv6("2001:0DB8:0:0:0:0:0:5")).toBe("2001:db8::5")
    expect(canonicalIpv6("::")).toBe("::")
    expect(canonicalIpv6("::1")).toBe("::1")
    expect(canonicalIpv6("1:0:0:2:0:0:0:3")).toBe("1:0:0:2::3")
    expect(canonicalIpv6("::ffff:192.168.1.1")).toBe("::ffff:c0a8:101")
    expect(canonicalIpv6("1:2:3:4:5:6:7:8")).toBe("1:2:3:4:5:6:7:8")
    expect(canonicalIpv6("1:2:3:4:5:6:1.2.3.4")).toBe("1:2:3:4:5:6:102:304")
    expect(canonicalIpv6("not-an-ip")).toBeNull()
  })
})

describe("publicKeyFingerprint / splitTlsNames / normalizeTlsNames", () => {
  it("指纹是证书 SubjectPublicKeyInfo DER 的 SHA-256，PEM 与 DER 入参结果一致", () => {
    const material = issueSelfSigned(KEY, ["desktop-abc.corp.example"], NOW)
    const cert = new X509Certificate(material.cert)
    const expected = createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("hex")
    expect(material.fingerprint).toBe(expected)
    expect(publicKeyFingerprint(material.cert)).toBe(expected)
    expect(publicKeyFingerprint(cert.raw)).toBe(expected)
    expect(material.fingerprint).toMatch(/^[0-9a-f]{64}$/)
  })

  it("splitTlsNames 把 IP 与 DNS 分开、去方括号、大小写不敏感去重", () => {
    expect(splitTlsNames(["10.76.241.71", "DESKTOP-MTPDTF6"])).toEqual({ dns: ["desktop-mtpdtf6"], ip: ["10.76.241.71"] })
    expect(splitTlsNames(["[2001:DB8::5]", "Desktop-ABC.corp.example", " 127.0.0.1 ", "", "  ", "[]"]))
      .toEqual({ dns: ["desktop-abc.corp.example"], ip: ["2001:db8::5", "127.0.0.1"] })
    expect(splitTlsNames([])).toEqual({ dns: [], ip: [] })
  })

  it("normalizeTlsNames 统一加前缀、去重排序，IPv6 用规范写法", () => {
    expect(normalizeTlsNames(["DESKTOP-ABC", "10.0.0.5", "2001:DB8:0:0::5", "2001:db8::5", "desktop-abc"]))
      .toEqual(["dns:desktop-abc", "ip:10.0.0.5", "ip:2001:db8::5"])
  })
})

describe("issueSelfSigned", () => {
  const issued = issueSelfSigned(KEY, ["desktop-abc.corp.example", "10.0.0.5", "[2001:db8::5]"], NOW)
  const cert = new X509Certificate(issued.cert)

  it("能被 Node 解析成 X.509 v3：CA:TRUE、serverAuth、keyUsage 位齐全，自签可验", () => {
    expect(cert.subject).toBe("CN=desktop-abc.corp.example")
    expect(cert.issuer).toBe("CN=desktop-abc.corp.example")
    expect(cert.ca).toBe(true)
    expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"])
    // Node 的 keyUsage 返回的是扩展密钥用途；keyUsage 的位直接看扩展的 DER：
    // OID 2.5.29.15 + critical TRUE + OCTET STRING(BIT STRING: 未用 1 位, 0xa6)。
    expect(cert.raw.includes(Buffer.from("0603551d0f0101ff0404030201a6", "hex"))).toBe(true)
    expect(cert.verify(cert.publicKey)).toBe(true)
    expect(cert.checkIssued(cert)).toBe(true)
    expect(cert.publicKey.asymmetricKeyType).toBe("rsa")
  })

  it("SAN 含每个名字：DNS 是 dNSName，IPv4/IPv6 是 iPAddress，标准主机名校验通过", () => {
    const names = sanSet(cert)
    expect(names).toContain("DNS:desktop-abc.corp.example")
    expect(names).toContain("IP Address:10.0.0.5")
    expect(identityError("desktop-abc.corp.example", cert)).toBeUndefined()
    expect(identityError("DESKTOP-ABC.CORP.EXAMPLE", cert)).toBeUndefined()
    expect(identityError("10.0.0.5", cert)).toBeUndefined()
    expect(identityError("2001:db8::5", cert)).toBeUndefined()
    expect(identityError("10.0.0.6", cert)?.code).toBe("ERR_TLS_CERT_ALTNAME_INVALID")
  })

  it("有效期是 now − 1 天到 now + validityDays，返回的 notAfter 与证书一致", () => {
    expect(cert.validFromDate.getTime()).toBe(NOW.getTime() - DAY)
    expect(cert.validToDate.getTime()).toBe(NOW.getTime() + DAEMON_TLS_VALIDITY_DAYS * DAY)
    expect(Date.parse(issued.notAfter)).toBe(cert.validToDate.getTime())
    expect(new Date(cert.validTo).toISOString()).toBe(issued.notAfter)
  })

  it("名字与指纹写回材料；没有 DNS 名时 CN 取第一个 IP，没有名字时回退固定值", () => {
    expect(issued.names).toEqual(["dns:desktop-abc.corp.example", "ip:10.0.0.5", "ip:2001:db8::5"])
    expect(issued.fingerprint).toBe(publicKeyFingerprint(cert.raw))
    expect(new X509Certificate(issueSelfSigned(KEY, ["10.0.0.5"], NOW).cert).subject).toBe("CN=10.0.0.5")
    expect(new X509Certificate(issueSelfSigned(KEY, [], NOW).cert).subject).toBe("CN=ServiceManagerBot")
    expect(new X509Certificate(issueSelfSigned(KEY, [], NOW).cert).subjectAltName ?? "").toBe("")
  })

  it("同一把密钥重签：指纹不变，序列号与 notAfter 变化", () => {
    const later = issueSelfSigned(KEY, ["desktop-abc.corp.example", "10.0.0.5", "[2001:db8::5]"], new Date(NOW.getTime() + 300 * DAY))
    const laterCert = new X509Certificate(later.cert)
    expect(later.fingerprint).toBe(issued.fingerprint)
    expect(laterCert.serialNumber).not.toBe(cert.serialNumber)
    expect(Date.parse(later.notAfter)).toBeGreaterThan(Date.parse(issued.notAfter))
    expect(sanSet(laterCert)).toEqual(sanSet(cert))
  })

  it("有效期参数不合法或 IP 写错时拒绝签发", () => {
    for (const days of [0, -1, 1.5, 3651, Number.NaN]) {
      expect(() => selfSignedCertificate({ privateKey: KEY, now: NOW, validityDays: days }), String(days)).toThrow("证书有效期必须是 1 到 3650 天")
    }
    expect(() => selfSignedCertificate({ privateKey: KEY, ip: ["10.0.0.999"], now: NOW })).toThrow("证书里的 IP 地址无效")
  })
})

describe("applyTlsMaterial", () => {
  it("内部字段不存在时返回 false，由调用方提示重启后生效", () => {
    const material: DaemonTlsMaterial = { key: KEY, ...issueSelfSigned(KEY, ["desktop-abc"], NOW) }
    // 真实监听上的热替换（新连接拿到新证书）由 acp-daemon-tls-listen.test.ts 用真实握手证明。
    expect(applyTlsMaterial({} as unknown as Parameters<typeof applyTlsMaterial>[0], material)).toBe(false)
  })
})

describe("tlsDaysLeft / tlsRenewalDue", () => {
  const issued = issueSelfSigned(KEY, ["desktop-abc.corp.example", "2001:db8::5"], NOW)
  const material: DaemonTlsMaterial = {
    key: KEY,
    cert: issued.cert,
    fingerprint: issued.fingerprint,
    notAfter: new Date(NOW.getTime() + 100 * DAY).toISOString(),
    names: issued.names,
  }

  it("剩余天数按整天向下取整，过期返回负数", () => {
    expect(tlsDaysLeft(material, NOW)).toBe(100)
    expect(tlsDaysLeft(material, new Date(NOW.getTime() + 100 * DAY - 1))).toBe(0)
    expect(tlsDaysLeft(material, new Date(NOW.getTime() + 102 * DAY))).toBe(-2)
  })

  it("剩余不足续期窗口或缺名字时到期；名字齐全且时间足够时不到期", () => {
    expect(tlsRenewalDue(material, ["desktop-abc.corp.example"], NOW)).toBe(false)
    const almost = new Date(NOW.getTime() + (100 - DAEMON_TLS_RENEW_BEFORE_DAYS) * DAY)
    expect(tlsRenewalDue(material, ["desktop-abc.corp.example"], almost)).toBe(true)
    // 新增名字没被证书覆盖。
    expect(tlsRenewalDue(material, ["desktop-abc.corp.example", "10.1.1.1"], NOW)).toBe(true)
    // IPv6 的不同写法按同一地址比较。
    expect(tlsRenewalDue({ ...material, names: ["ip:2001:db8::5"] }, ["2001:DB8:0:0::5"], NOW)).toBe(false)
    // 到期时间读不出来时按需要续期处理。
    expect(tlsRenewalDue({ ...material, notAfter: "not-a-date" }, [], NOW)).toBe(true)
  })
})

describe("loadDaemonTls / loadOrCreateDaemonTls / renewDaemonTls", () => {
  it("文件不存在返回 null；首次生成写入 v2 记录，私钥只以受保护形态出现", async () => {
    const dir = configDir()
    expect(loadDaemonTls(dir)).toBeNull()
    let calls = 0
    const material = await loadOrCreateDaemonTls(dir, ["DESKTOP-ABC", "10.0.0.5"], {
      protector: plainProtector, now: () => NOW,
      generateKeyPair: async () => {
        calls += 1
        return injectedKeys()
      },
    })
    expect(calls).toBe(1)
    expect(material.key).toBe(KEY)
    expect(material.fingerprint).toBe(publicKeyFingerprint(material.cert))
    expect(material.names).toEqual(["dns:desktop-abc", "ip:10.0.0.5"])
    expect(material.notAfter).toBe(issueSelfSigned(KEY, ["desktop-abc", "10.0.0.5"], NOW).notAfter)

    const raw = readFileSync(path.join(dir, ACP_DAEMON_TLS_FILE), "utf8")
    expect(raw).not.toContain("BEGIN PRIVATE KEY")
    expect(raw).not.toContain("PRIVATE KEY")
    const record = readRecord(dir)
    expect(record).toMatchObject({
      version: 2, cert: material.cert, fingerprint: material.fingerprint, notAfter: material.notAfter,
      names: material.names,
    })
    expect(record.key).toBe(Buffer.from(KEY, "utf8").toString("base64"))
    expect(existsSync(`${path.join(dir, ACP_DAEMON_TLS_FILE)}.tmp`)).toBe(false)

    const loaded = loadDaemonTls(dir, { protector: plainProtector })
    expect(loaded?.cert).toBe(material.cert)
    expect(loaded?.key).toBe(KEY)
    expect(loaded?.fingerprint).toBe(material.fingerprint)
  })

  it("保护器真正改写私钥；换一个解不开的保护器时报错", async () => {
    const xor = {
      protect: (bytes: Buffer) => Buffer.from(bytes.map((byte) => byte ^ 0xff)),
      unprotect: (bytes: Buffer) => Buffer.from(bytes.map((byte) => byte ^ 0xff)),
    }
    const dir = configDir()
    await loadOrCreateDaemonTls(dir, ["desktop-abc.corp.example"], {
      protector: xor, now: () => NOW, generateKeyPair: async () => injectedKeys(),
    })
    const record = readRecord(dir)
    expect(record.key).not.toBe(Buffer.from(KEY, "utf8").toString("base64"))
    expect(loadDaemonTls(dir, { protector: xor })?.key).toBe(KEY)
    expect(() => loadDaemonTls(dir, { protector: plainProtector })).toThrow("私钥无法解开")
    expect(() => loadDaemonTls(dir, { protector: plainProtector })).toThrow("重新配对")
  })

  it("第二次调用不重新生成、也不重新签发", async () => {
    const dir = configDir()
    let calls = 0
    const generateKeyPair = async (): Promise<{ privateKey: string; publicKey: string }> => {
      calls += 1
      return injectedKeys()
    }
    const first = await loadOrCreateDaemonTls(dir, ["desktop-abc"], { protector: plainProtector, now: () => NOW, generateKeyPair })
    const second = await loadOrCreateDaemonTls(dir, ["desktop-abc"], {
      protector: plainProtector, now: () => NOW, generateKeyPair,
    })
    expect(calls).toBe(1)
    expect(second.cert).toBe(first.cert)
  })

  it("进入续期窗口后自动续期：指纹与私钥不变、notAfter 前移、记录重写", async () => {
    const dir = configDir()
    const first = await loadOrCreateDaemonTls(dir, ["desktop-abc", "10.0.0.5"], {
      protector: plainProtector, now: () => NOW, generateKeyPair: async () => injectedKeys(),
    })
    const later = new Date(NOW.getTime() + 340 * DAY)
    const renewed = await loadOrCreateDaemonTls(dir, ["desktop-abc", "10.0.0.5"], {
      protector: plainProtector, now: () => later,
      generateKeyPair: async () => { throw new Error("续期不应重新生成密钥") },
    })
    expect(renewed.key).toBe(first.key)
    expect(renewed.fingerprint).toBe(first.fingerprint)
    expect(renewed.cert).not.toBe(first.cert)
    expect(new X509Certificate(renewed.cert).serialNumber).not.toBe(new X509Certificate(first.cert).serialNumber)
    expect(Date.parse(renewed.notAfter)).toBe(later.getTime() + DAEMON_TLS_VALIDITY_DAYS * DAY)
    expect(readRecord(dir).cert).toBe(renewed.cert)
    expect(readRecord(dir).notAfter).toBe(renewed.notAfter)
    expect(loadDaemonTls(dir, { protector: plainProtector })?.cert).toBe(renewed.cert)
  })

  it("所需名字增加时续期，并把记录里的旧名字与本次名字都签进去", async () => {
    const dir = configDir()
    const first = await loadOrCreateDaemonTls(dir, ["desktop-abc"], {
      protector: plainProtector, now: () => NOW, generateKeyPair: async () => injectedKeys(),
    })
    const renewed = await loadOrCreateDaemonTls(dir, ["desktop-abc", "10.1.1.1"], {
      protector: plainProtector, now: () => new Date(NOW.getTime() + DAY),
      generateKeyPair: async () => { throw new Error("续期不应重新生成密钥") },
    })
    expect(renewed.fingerprint).toBe(first.fingerprint)
    expect(renewed.names).toEqual(["dns:desktop-abc", "ip:10.1.1.1"])
    const cert = new X509Certificate(renewed.cert)
    expect(sanSet(cert)).toEqual(new Set(["DNS:desktop-abc", "IP Address:10.1.1.1"]))
    expect(identityError("10.1.1.1", cert)).toBeUndefined()
  })

  it("renewDaemonTls 直接续期；没有记录时按首次生成处理", async () => {
    const dir = configDir()
    const created = await renewDaemonTls(dir, ["desktop-abc"], { protector: plainProtector, now: () => NOW })
    expect(created.key).toBeTruthy()
    expect(created.names).toEqual(["dns:desktop-abc"])
    const renewed = await renewDaemonTls(dir, ["desktop-abc"], { protector: plainProtector, now: () => new Date(NOW.getTime() + DAY) })
    expect(renewed.fingerprint).toBe(created.fingerprint)
    expect(Date.parse(renewed.notAfter)).toBeGreaterThan(Date.parse(created.notAfter))
  })

  it("记录损坏、版本 1、指纹与证书不符、名字类型不对都抛错", () => {
    const broken = configDir()
    writeFileSync(path.join(broken, ACP_DAEMON_TLS_FILE), "{not json")
    expect(() => loadDaemonTls(broken)).toThrow("Daemon 接入证书记录无效")

    const legacy = configDir()
    writeFileSync(path.join(legacy, ACP_DAEMON_TLS_FILE), JSON.stringify({
      version: 1, pfx: "AA==", passphrase: "AA==", cert: "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n",
      fingerprint: "a".repeat(64), notAfter: NOW.toISOString(),
    }))
    expect(() => loadDaemonTls(legacy)).toThrow("PFX")
    expect(() => loadDaemonTls(legacy)).toThrow("重新配对")

    const unknownVersion = configDir()
    writeFileSync(path.join(unknownVersion, ACP_DAEMON_TLS_FILE), JSON.stringify({ version: 3 }))
    expect(() => loadDaemonTls(unknownVersion)).toThrow("Daemon 接入证书记录无效")
  })

  it("指纹与证书不符、私钥与证书不配对、名字字段类型不对都拒绝加载", async () => {
    const issued = issueSelfSigned(KEY, ["desktop-abc"], NOW)
    const base = {
      version: 2, key: Buffer.from(KEY, "utf8").toString("base64"), cert: issued.cert,
      fingerprint: issued.fingerprint, notAfter: issued.notAfter, names: issued.names,
    }

    const tampered = configDir()
    writeFileSync(path.join(tampered, ACP_DAEMON_TLS_FILE), JSON.stringify({ ...base, fingerprint: "b".repeat(64) }))
    expect(() => loadDaemonTls(tampered)).toThrow("证书与公钥指纹不符")

    const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    const mismatched = configDir()
    writeFileSync(path.join(mismatched, ACP_DAEMON_TLS_FILE), JSON.stringify({ ...base, key: Buffer.from(otherKey, "utf8").toString("base64") }))
    expect(() => loadDaemonTls(mismatched, { protector: plainProtector })).toThrow("私钥与证书不配对")

    const badNames = configDir()
    writeFileSync(path.join(badNames, ACP_DAEMON_TLS_FILE), JSON.stringify({ ...base, names: [1] }))
    expect(() => loadDaemonTls(badNames)).toThrow("Daemon 接入证书记录无效")
  })

  it("已存在的损坏文件不会被重新生成覆盖", async () => {
    const dir = configDir()
    writeFileSync(path.join(dir, ACP_DAEMON_TLS_FILE), JSON.stringify({ version: 2, fingerprint: "bad" }))
    await expect(loadOrCreateDaemonTls(dir, ["desktop-abc"], {
      protector: plainProtector, generateKeyPair: async () => { throw new Error("不应生成") },
    })).rejects.toThrow("Daemon 接入证书记录无效")
    expect(readRecord(dir).fingerprint).toBe("bad")
  })
})
