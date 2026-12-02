// Download the files undroid.dev hosts and rebuild whole images from the
// 1 MiB pieces (format: scripts/build-site.mjs, web/sw.js).
//   npm run fetch-images   (or: node node/fetch-site-images.mjs [undroid repo])
import { existsSync, mkdirSync, openSync, writeSync, closeSync, ftruncateSync, statSync, renameSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const repo = resolve(process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), ".."));
const SITE = "https://undroid.dev";
const run = join(repo, "run"), distros = join(repo, "distros");
mkdirSync(run, { recursive: true });
mkdirSync(distros, { recursive: true });

async function get(url, tries = 5) {
	for (let i = 1; ; i++) {
		try {
			const r = await fetch(url);
			if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
			return new Uint8Array(await r.arrayBuffer());
		} catch (e) {
			if (i >= tries) throw e;
			await new Promise((r) => setTimeout(r, 1000 * i));
		}
	}
}

async function plain(name, dst) {
	if (existsSync(dst)) return console.log(`have ${dst}`);
	await writeFile(dst + ".part", await get(`${SITE}/${name}`));
	renameSync(dst + ".part", dst);
	console.log(`got ${dst} (${(statSync(dst).size / 1048576).toFixed(1)} MiB)`);
}

async function image(name, dst) {
	if (existsSync(dst)) return console.log(`have ${dst}`);
	const m = JSON.parse(new TextDecoder().decode(await get(`${SITE}/img/${name}.json`)));
	const zero = new Set(m.zero || []), raw = new Set(m.plain || []);
	const n = Math.ceil(m.size / m.piece);
	const fd = openSync(dst + ".part", "w");
	ftruncateSync(fd, m.size); // all-zero pieces stay holes
	const todo = [];
	for (let i = 0; i < n; i++) if (!zero.has(i)) todo.push(i);
	let done = 0, next = 0;
	const worker = async () => {
		while (next < todo.length) {
			const i = todo[next++];
			let b = await get(`${SITE}/img/${name}/${m.version}/${String(i).padStart(6, "0")}`);
			if (m.encoding === "gzip" && !raw.has(i)) b = gunzipSync(b);
			writeSync(fd, b, 0, b.length, i * m.piece);
			if (++done % 100 === 0) console.log(`${name}: ${done}/${todo.length}`);
		}
	};
	await Promise.all(Array.from({ length: 16 }, worker));
	closeSync(fd);
	renameSync(dst + ".part", dst);
	console.log(`got ${dst}: ${(m.size / 1048576).toFixed(0)} MiB, ${todo.length} pieces`);
}

await plain("kernel.wasm", join(run, "kernel.wasm"));
await plain("base.cpio", join(run, "base.cpio"));
await plain("data-preboot-10.kwsparse.gz", join(run, "data-preboot-10.kwsparse.gz"));
await image("alpine", join(distros, "alpine.erofs"));
await image("vendor", join(run, "vendor.img"));
await image("system", join(run, "system.img"));
