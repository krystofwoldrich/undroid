// Boot Undroid (Android 13 on unkernel) headless in Node, like web/android.js
// does in the browser, and expose:
//   - an HTTP viewer: GET / (page), /frame.png, POST /tap?x=&y= (0..1),
//     /swipe?x1=&y1=&x2=&y2=&ms=, /key?code=<linux keycode>, /exec (body: sh)
//   - adb: host TCP 127.0.0.1:ADB_PORT -> guest 127.0.0.1:5555 (vm.connect)
// Usage: npm run node   (or: node node/undroid-node.mjs [undroid repo])
// Env: CPUS (4), MEM (2048 MiB), HTTP_PORT (8790), ADB_PORT (15555), ADB_SECURE=1
import { createKernel, createImageFromKwsparse, BTN_LEFT } from "unkernel/node";
import { existsSync, readFileSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { deflateSync, gunzipSync, crc32 } from "node:zlib";
import { Readable, Writable } from "node:stream";

const repo = resolve(process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), ".."));
const run = join(repo, "run");
const HTTP_PORT = Number(process.env.HTTP_PORT || 8790);
const ADB_PORT = Number(process.env.ADB_PORT || 15555);
const CPUS = Number(process.env.CPUS || 4);
const MEM = Number(process.env.MEM || 2048);
const t0 = Date.now();
const logFile = join(run, "node-boot.log");
const log = (s) => {
	const line = `[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`;
	console.log(line);
	appendFileSync(logFile, line + "\n");
};

// Same as web/android.js
const SCRIPTS = ["android-chroot.sh", "android-init.sh", "android-boot.sh", "android-hwc.sh", "android-gfx.sh", "android-vintf.sh", "android-crash.sh",
	"android-net.sh", "android-timeline.sh", "android-install.sh", "android-webview.sh", "android-kernel-config.gz",
	"install-webview.apk.gz"];
const CMDLINE = "console=hvc0 rdinit=/init kw.user=root printk.devkmsg=on log_buf_len=16M " +
	"selinux_permissive androidboot.hardware=waydroid kwinput.touch=1";

// /data: a 4 GiB sparse ext4 file, filled once from the pre-booted template
const dataImg = join(run, "data.img");
if (!existsSync(dataImg)) {
	const tpl = gunzipSync(readFileSync(join(run, "data-preboot-10.kwsparse.gz")));
	await createImageFromKwsparse(dataImg, tpl);
	log("created run/data.img from the pre-booted template");
}

log(`boot: cpus=${CPUS} mem=${MEM}MiB`);
const vm = await createKernel({
	worker: true,
	kernel: readFileSync(join(run, "kernel.wasm")),
	initrd: readFileSync(join(run, "base.cpio")),
	cmdline: CMDLINE,
	distro: join(repo, "distros/alpine.erofs"),
	disks: [
		{ kind: "file", path: join(run, "system.img"), readOnly: true },
		{ kind: "file", path: join(run, "vendor.img"), readOnly: true },
		{ kind: "file", path: dataImg },
	],
	cpus: CPUS,
	memoryMiB: MEM,
	gpu: true,
	display: { width: 540, height: 960 },
	net: { kind: "net", backend: { kind: "direct" } },
	log: (m) => log(`kernel: ${m}`),
});
log(`booted (transport ${vm.transport})`);
vm.onOutput((b) => appendFileSync(join(run, "node-console.log"), b));
vm.exited.then((r) => { log(`exited: ${JSON.stringify(r)}`); process.exit(0); });

const exec = (cmd, opts = {}) => vm.exec("sh", ["-c", cmd], { user: "root", timeout: 300_000, ...opts });
for (const name of SCRIPTS) {
	const buf = readFileSync(join(repo, "docker", name));
	let input = name.endsWith(".gz") ? new Uint8Array(buf) : buf.toString("utf8");
	// adbd: init.usb.rc names /system/bin/adbd (the APEX's init.rc overrides it with
	// /apex/com.android.adbd/bin/adbd); android-init.sh's missing-binary pass would
	// turn it into /system/bin/true, so keep that one service as it is
	if (name === "android-init.sh") {
		const a = "if (bin !~ /^\\/(system|vendor)\\//) return 0";
		if (!input.includes(a)) throw new Error("android-init.sh: anchor for adbd not found");
		input = input.replace(a, `${a}\n\t\t\tif (bin == "/system/bin/adbd") return 0`);
	}
	// ADB_SECURE=1: ro.adb.secure=1 through a bound copy of vendor/build.prop
	// (the same way android-init.sh changes ro.zygote); ro.* is fixed by its first definition
	if (name === "android-init.sh" && process.env.ADB_SECURE === "1") {
		const anchor = "# ... and no 32-bit BoringSSL";
		if (!input.includes(anchor)) throw new Error("android-init.sh: anchor for ADB_SECURE not found");
		input = input.replace(anchor, [
			"cp $A/vendor/build.prop /tmp/adb-secure.prop && echo ro.adb.secure=1 >> /tmp/adb-secure.prop &&",
			"\tmount --bind /tmp/adb-secure.prop $A/vendor/build.prop && echo 'ro.adb.secure: 1 (vendor/build.prop)'",
			anchor,
		].join("\n"));
		log("ADB_SECURE=1: android-init.sh will set ro.adb.secure=1");
	}
	const r = await exec(`mkdir -p /mnt/host && cat > /mnt/host/${name} && chmod 755 /mnt/host/${name}`, { input });
	if (r.exitCode !== 0) log(`copy ${name}: exit ${r.exitCode} ${r.stderr}`);
}
log("scripts in the guest; starting Android's init");
exec(`LOG_LINES=1 ANDROID_WAYLAND=0 /mnt/host/android-init.sh 1800 > /tmp/init-report.txt 2>&1`)
	.then((r) => log(`android-init.sh ended: exit ${r.exitCode}`)).catch((e) => log(`init: ${e}`));

// A shell in Android's namespaces (init's PID, mount, UTS)
const IN_ANDROID = "IPID=$(ps -o pid,args | awk '$2 == \"/system/bin/init\" && $3 == \"second_stage\" {print $1; exit}'); " +
	"if [ -z \"$IPID\" ]; then echo NOINIT; exit 3; fi; nsenter -t \"$IPID\" -m -p -u -r -w ";
const android = (cmd, opts) => exec(`${IN_ANDROID} /system/bin/sh -c ${sq("export PATH=/product/bin:/apex/com.android.runtime/bin:/apex/com.android.art/bin:/system_ext/bin:/system/bin:/system/xbin:/odm/bin:/vendor/bin:/vendor/xbin; " + cmd)}`, opts);
const sq = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

// Boot probe, as the page does
let ready = false;
const watch = async () => {
	try {
		const r = await android("getprop | grep -E '^\\[(sys\\.boot_completed|init\\.svc\\.(zygote|system_server|surfaceflinger))\\]:'", { timeout: 20_000 });
		const out = String(r.stdout || "").trim().replace(/\n/g, " ");
		log(`probe: ${out || "(nothing)"}`);
		if (/\[sys\.boot_completed\]: \[1\]/.test(out)) { ready = true; log("Android is ready (boot completed)"); setupAdb(); return; }
	} catch (e) { log(`probe failed: ${e?.message || e}`); }
	setTimeout(watch, 10_000);
};
setTimeout(watch, 8_000);

// adb: put the host's key in adb_keys, adbd on TCP 5555
async function setupAdb() {
	const pub = join(homedir(), ".android/adbkey.pub");
	const key = existsSync(pub) ? readFileSync(pub, "utf8").trim() : "";
	const cmd = [
		key ? `mkdir -p /data/misc/adb && echo '${key}' >> /data/misc/adb/adb_keys && chown 1000:2000 /data/misc/adb/adb_keys && chmod 640 /data/misc/adb/adb_keys` : "true",
		"setprop service.adb.tcp.port 5555",
		"setprop persist.sys.usb.config adb",
		// init's service first (it makes /dev/socket/adbd, which the "Allow USB
		// debugging?" prompt needs); our own daemon if init's does not stay up
		"start adbd",
		"sleep 3",
		"if [ \"$(getprop init.svc.adbd)\" != running ]; then (setsid /apex/com.android.adbd/bin/adbd --root_seclabel=u:r:su:s0 </dev/null >/dev/null 2>&1 &); sleep 3; echo fallback=setsid; fi",
		"echo debuggable=$(getprop ro.debuggable) secure=$(getprop ro.adb.secure) build=$(getprop ro.build.type) adbd=$(getprop init.svc.adbd)",
	].join("; ");
	const r = await android(cmd, { timeout: 60_000 });
	log(`adb setup: ${String(r.stdout).trim()} ${String(r.stderr).trim()}`);
}

// TCP forward for adb
net.createServer(async (sock) => {
	try {
		const g = await vm.connect(5555);
		Readable.fromWeb(g.readable).pipe(sock);
		sock.pipe(Writable.fromWeb(g.writable));
		sock.on("close", () => g.close?.());
	} catch (e) {
		log(`adb forward: ${e?.message || e}`);
		sock.destroy();
	}
}).listen(ADB_PORT, "127.0.0.1", () => log(`adb forward on 127.0.0.1:${ADB_PORT}`));

// PNG of the current frame
function png(f) {
	const { width: w, height: h, data } = f;
	const raw = Buffer.alloc((w * 4 + 1) * h);
	for (let y = 0; y < h; y++) {
		raw[y * (w * 4 + 1)] = 0;
		Buffer.from(data.buffer, data.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
	}
	const chunk = (type, body) => {
		const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
		const tb = Buffer.concat([Buffer.from(type), body]);
		const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(tb) >>> 0);
		return Buffer.concat([len, tb, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function tap(x, y) {
	vm.evdev?.moveTo(x, y); vm.evdev?.tabletButton(BTN_LEFT, true);
	await sleep(60);
	vm.evdev?.tabletButton(BTN_LEFT, false);
}
async function swipe(x1, y1, x2, y2, ms = 300) {
	const steps = Math.max(5, Math.round(ms / 16));
	vm.evdev?.moveTo(x1, y1); vm.evdev?.tabletButton(BTN_LEFT, true);
	for (let i = 1; i <= steps; i++) { await sleep(ms / steps); vm.evdev?.moveTo(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps); }
	vm.evdev?.tabletButton(BTN_LEFT, false);
}

const PAGE = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>Undroid in Node</title>
<style>body{margin:0;background:#111;color:#ccc;font:13px system-ui;display:flex;flex-direction:column;align-items:center;gap:8px;padding:8px}
canvas{max-height:90vh;max-width:100%;touch-action:none;user-select:none;background:#000}button{font:inherit}</style>
<canvas id=s></canvas><div><button data-k=158>Back</button> <button data-k=102>Home</button> <button data-k=580>Recents</button> <span id=st></span></div>
<script>
const s=document.getElementById('s'),cv=s,st=document.getElementById('st');
let seq='',shown=0,fps=0;setInterval(async()=>{fps=shown;shown=0;st.textContent=fps+' fps · '+(await (await fetch('/status')).text())},1000);
async function loop(){for(;;){try{const r=await fetch('/frame.png?seq='+seq,{cache:'no-store'});if(r.status!==200){await new Promise(z=>setTimeout(z,250));continue}
 const h=r.headers.get('x-seq');const b=await createImageBitmap(await r.blob());if(h!==seq){shown++}seq=h;cv.width=b.width;cv.height=b.height;cv.getContext('2d').drawImage(b,0,0);b.close()}catch(e){st.textContent=e;await new Promise(z=>setTimeout(z,1000))}}}loop();
let d=null;const at=e=>{const r=s.getBoundingClientRect();return[(e.clientX-r.left)/r.width,(e.clientY-r.top)/r.height]};
s.onpointerdown=e=>{d={p:at(e),t:Date.now()};e.preventDefault()};
s.onpointerup=e=>{if(!d)return;const p=at(e),ms=Date.now()-d.t;const dx=p[0]-d.p[0],dy=p[1]-d.p[1];
 fetch(Math.hypot(dx,dy)<0.02?'/tap?x='+p[0]+'&y='+p[1]:'/swipe?x1='+d.p[0]+'&y1='+d.p[1]+'&x2='+p[0]+'&y2='+p[1]+'&ms='+Math.max(150,ms),{method:'POST'});d=null};
document.querySelectorAll('button').forEach(b=>b.onclick=()=>fetch('/key?code='+b.dataset.k,{method:'POST'}));
</script>`;

createServer(async (req, res) => {
	const u = new URL(req.url, "http://x");
	const n = (k) => Number(u.searchParams.get(k));
	try {
		if (u.pathname === "/") return res.end(PAGE);
		if (u.pathname === "/status") return res.end(`${ready ? "ready" : "booting"} · ${((Date.now() - t0) / 1000).toFixed(0)}s · display ${JSON.stringify(vm.display?.mode)}`);
		if (u.pathname === "/frame.png") {
			// Long poll: with ?seq=N, answer only once the guest has a frame newer than N (or after 2 s)
			const want = u.searchParams.get("seq");
			const deadline = Date.now() + 2000;
			// The frame number is a CRC32 of the pixels: vm.frameSeq also moves when nothing changed
			const id = (f) => (crc32(f.data) >>> 0).toString(16);
			let f = await Promise.race([vm.readFrame(), sleep(2000).then(() => vm.frame())]);
			while (f && want !== null && id(f) === want && Date.now() < deadline) {
				await sleep(8);
				f = await vm.readFrame();
			}
			if (!f) { res.statusCode = 204; return res.end(); }
			res.setHeader("x-seq", id(f));
			res.setHeader("content-type", "image/png");
			return res.end(png(f));
		}
		if (u.pathname === "/tap") { await tap(n("x"), n("y")); return res.end("ok"); }
		if (u.pathname === "/swipe") { await swipe(n("x1"), n("y1"), n("x2"), n("y2"), n("ms") || 300); return res.end("ok"); }
		if (u.pathname === "/key") { const c = n("code"); vm.evdev?.key(c, true); await sleep(50); vm.evdev?.key(c, false); return res.end("ok"); }
		if (u.pathname === "/exec" && req.method === "POST") {
			let body = ""; for await (const c of req) body += c;
			const r = u.searchParams.get("android") ? await android(body) : await exec(body);
			return res.end(`exit ${r.exitCode}\n${r.stdout}${r.stderr}`);
		}
		res.statusCode = 404; res.end();
	} catch (e) { res.statusCode = 500; res.end(String(e?.stack || e)); }
}).listen(HTTP_PORT, "0.0.0.0", () => log(`viewer on http://0.0.0.0:${HTTP_PORT}/`));

process.on("SIGINT", async () => { log("SIGINT: sync and stop"); try { await vm.sync(); } catch {} process.exit(0); });
