// Runs protobufjs (what Node's createAndroidGrpc loads the emulator's file with) over a proto shaped like
// emulator_controller.proto and records what it makes of requests and replies; the native codec replays it.
//   node scripts/fn7/android-proto-oracle.mjs [--write]
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import protobuf from "protobufjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const out = path.join(here, "../../tests/fixtures/fn7-l7d/android-proto-node.json")
const PROTO = `syntax = "proto3";
option java_package = "com.android.emulator.control";
package android.emulation.control;
import "google/protobuf/empty.proto";

// The emulator's control service (the methods the pane calls).
service EmulatorController {
  rpc getScreenshot(ImageFormat) returns (Image) {}
  rpc streamScreenshot(ImageFormat) returns (stream Image) {}
  rpc sendTouch(TouchEvent) returns (google.protobuf.Empty) {}
  rpc sendKey(KeyboardEvent) returns (google.protobuf.Empty) {}
  rpc setClipboard(ClipData) returns (google.protobuf.Empty) {}
  rpc setPhysicalModel(PhysicalModelValue) returns (google.protobuf.Empty) {}
  rpc setVmState(VmRunState) returns (google.protobuf.Empty) {}
}
message ImageFormat {
  enum ImgFormat { PNG = 0; RGBA8888 = 1; RGB888 = 2; }
  ImgFormat format = 1;
  Rotation rotation = 2;
  uint32 width = 3;
  uint32 height = 4;
  uint32 display = 5;
  reserved 6, 7;
}
message Rotation {
  enum SkinRotation { PORTRAIT = 0; LANDSCAPE = 1; REVERSE_PORTRAIT = 2; REVERSE_LANDSCAPE = 3; }
  SkinRotation rotation = 1;
  double xAxis = 2;
  double yAxis = 3;
  double zAxis = 4;
}
message Image {
  ImageFormat format = 1;
  uint32 width = 2 [deprecated = true];
  uint32 height = 3 [deprecated = true];
  bytes image = 4;
  uint32 seq = 5;
  uint64 timestampUs = 6;
}
message Touch {
  int32 x = 1; int32 y = 2; int32 identifier = 3; int32 pressure = 4;
  int32 touch_major = 5; int32 touch_minor = 6;
  enum EventExpiration { EVENT_EXPIRATION_UNSPECIFIED = 0; NEVER_EXPIRE = 1; }
  EventExpiration expiration = 7;
}
message TouchEvent { repeated Touch touches = 1; int32 display = 2; }
message KeyboardEvent {
  enum KeyCodeType { Usb = 0; Evdev = 1; XKB = 2; Win = 3; Mac = 4; }
  enum KeyEventType { keydown = 0; keyup = 1; keypress = 2; }
  KeyCodeType codeType = 1;
  KeyEventType eventType = 2;
  int32 keyCode = 3;
  string key = 4;
  string text = 5;
}
message ClipData { string text = 1; }
message ParameterValue { repeated float data = 1 [packed = true]; }
message PhysicalModelValue {
  enum PhysicalType { POSITION = 0; ROTATION = 1; MAGNETIC_FIELD = 2; }
  enum State { OK = 0; NO_SERVICE = -3; DISABLED = -2; UNKNOWN = -1; }
  PhysicalType target = 1;
  State status = 2;
  ParameterValue value = 3;
}
message VmRunState {
  enum RunState { UNKNOWN = 0; RUNNING = 1; RESTORE_VM = 2; PAUSED = 3; SAVE_VM = 4; SHUTDOWN = 5; TERMINATE = 7; RESET = 9; }
  RunState state = 1;
}
message Everything {
  double d = 1; float f = 2; int32 i32 = 3; int64 i64 = 4; uint32 u32 = 5; uint64 u64 = 6;
  sint32 s32 = 7; sint64 s64 = 8; fixed32 x32 = 9; fixed64 x64 = 10; sfixed32 sx32 = 11; sfixed64 sx64 = 12;
  bool b = 13; string s = 14; bytes raw = 15;
  repeated int32 packed = 16; repeated string names = 17; repeated Touch touches = 18;
  oneof pick { string first = 19; int32 second = 20; }
  map<string, int32> table = 21;
  VmRunState.RunState run = 22;
}
`
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "l7d-proto-")), "emulator_controller.proto")
fs.writeFileSync(file, PROTO)
const root = await protobuf.load(file)
const service = root.lookupService("android.emulation.control.EmulatorController")
service.resolveAll()

const hex = (bytes) => Buffer.from(bytes).toString("hex")
const plain = (value) =>
  JSON.parse(
    JSON.stringify(value, (_, v) => (v && typeof v === "object" && v.type === "Buffer" ? { base64: Buffer.from(v.data).toString("base64") } : v)),
  )
const requests = []
const ask = (method, args) => {
  const m = service.methods[method]
  m.resolve()
  const type = m.resolvedRequestType
  const failure = type.verify(args)
  const entry = { method, request: args, verifies: !failure, requestType: type.fullName.slice(1), responseType: m.resolvedResponseType.fullName.slice(1) }
  if (!failure) entry.hex = hex(type.encode(args).finish())
  requests.push(entry)
}
ask("getScreenshot", {})
ask("getScreenshot", { format: 1, width: 360, height: 640 })
ask("streamScreenshot", {})
ask("sendTouch", { touches: [{ x: 10, y: -20, identifier: 1, pressure: 1 }, { x: 0, y: 0 }], display: 0 })
ask("sendTouch", { touches: [] })
ask("sendKey", { eventType: 2, key: "GoHome" })
ask("sendKey", { eventType: 2, key: "Enter" })
ask("sendKey", { codeType: 0, eventType: 0, keyCode: 224 })
ask("sendKey", { codeType: 0, eventType: 2, keyCode: 25 })
ask("setClipboard", { text: "héllo \u{1F600} wörld" })
ask("setClipboard", { text: "" })
ask("setPhysicalModel", { target: 1, value: { data: [0, 0, 90] }, interpolation: 1 })
ask("setPhysicalModel", { target: 1, value: { data: [0, 0, 0] }, interpolation: 1 })
ask("setPhysicalModel", { target: 1, status: -3, value: { data: [0.5, -1.25] } })
ask("setVmState", { state: 5 })
ask("setVmState", { state: 4 })
// refused before sending
ask("sendKey", { eventType: 9 })
ask("sendKey", { eventType: 1.5 })
ask("sendKey", { key: 5 })
ask("sendTouch", { touches: {} })
ask("sendTouch", { touches: [{ x: "1" }] })
ask("setClipboard", { text: null })
ask("setPhysicalModel", { value: { data: ["a"] } })
ask("setVmState", { state: 6 })

const everything = root.lookupType("android.emulation.control.Everything")
const messages = []
const roundTrip = (args) => {
  const failure = everything.verify(args)
  const entry = { request: args, verifies: !failure }
  if (!failure) {
    const bytes = everything.encode(args).finish()
    entry.hex = hex(bytes)
    entry.object = plain(everything.toObject(everything.decode(bytes), { bytes: Buffer }))
  }
  messages.push(entry)
}
roundTrip({})
roundTrip({ d: 1.5, f: 0.5, i32: -1, i64: 300, u32: 4000000000, u64: 5000000000, s32: -2, s64: -3, x32: 7, x64: 8, sx32: -9, sx64: -10, b: true, s: "str", raw: Buffer.from([1, 2, 3]) })
roundTrip({ d: 0, f: 0, i32: 0, u32: 0, b: false, s: "", raw: Buffer.alloc(0) })
roundTrip({ packed: [1, 2, 300, -1], names: ["a", "", "ünï"], touches: [{ x: 1 }, { y: 2, expiration: 1 }] })
roundTrip({ packed: [], names: [], touches: [] })
roundTrip({ first: "one" })
roundTrip({ second: 2 })
roundTrip({ first: "one", second: 2 })
roundTrip({ run: 7 })
roundTrip({ run: 8 })
roundTrip({ i32: 1.5 })
roundTrip({ s: 1 })
roundTrip({ b: 1 })
roundTrip({ packed: "x" })
roundTrip({ touches: [1] })

const replies = []
const image = root.lookupType("android.emulation.control.Image")
const reply = (args, tail = "") => {
  const bytes = Buffer.concat([Buffer.from(image.encode(args).finish()), Buffer.from(tail, "hex")])
  replies.push({ hex: hex(bytes), object: plain(image.toObject(image.decode(bytes), { bytes: Buffer })) })
}
const png = Buffer.from("89504e470d0a1a0a00", "hex")
reply({ format: { width: 360, height: 640 }, image: png, seq: 3 })
reply({ width: 1080, height: 2400, image: png })
reply({ format: { format: 0, rotation: { rotation: 1, xAxis: 1.5 }, width: 10, height: 20, display: 2 }, width: 1, height: 2, image: png, seq: 9, timestampUs: 123456789012 })
reply({})
reply({ seq: 7 }, "f80100") // an unknown varint field (id 31)
reply({ seq: 7 }, "fa010161") // an unknown length-delimited field
reply({ seq: 7 }, "fd0111111111") // an unknown 32-bit field
reply({ seq: 7 }, "f9010102030405060708") // an unknown 64-bit field
reply({ width: 5 }, "1805") // height sent twice? (3 = 5 then 3 = ...)
const broken = [{ hex: "0a", note: "truncated length" }, { hex: "2005ff", note: "unterminated varint after seq" }, { hex: "22ff01", note: "bytes longer than the buffer" }]
for (const entry of broken) {
  try {
    image.decode(Buffer.from(entry.hex, "hex"))
    entry.decodes = true
  } catch {
    entry.decodes = false
  }
}
const doc = { proto: PROTO, requests, messages, replies, broken }
const text = JSON.stringify(doc, null, 2) + "\n"
if (process.argv.includes("--write")) fs.writeFileSync(out, text)
else process.stdout.write(`${requests.length} requests, ${messages.length} messages, ${replies.length} replies\n`)
