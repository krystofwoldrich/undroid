## Changes in this fork

This fork runs the same Android in **Node.js**, with no browser and no Docker. It adds a web viewer for the screen and an adb connection. The original project is [PycKamil/undroid](https://github.com/PycKamil/undroid). The original README starts after this section.

New files:

- `node/fetch-site-images.mjs`: downloads the prebuilt files that undroid.dev serves (kernel, initramfs, Alpine, `system.img`, `vendor.img`, the `/data` template). It joins the 1 MiB pieces back into whole images in `run/` and `distros/`.
- `node/undroid-node.mjs`: boots Android in Node with the unkernel SDK (`createKernel`, kernel in a worker thread). It uses the same command line, disks and guest scripts as `web/android.js`. It starts the web viewer and the adb forward.

### Run Android in Node

Node 24 or newer.

```sh
npm install
npm run fetch-images   # once: about 600 MB download, 1.6 GB on disk
npm run node           # boots Android; "Android is ready" after about 30-60 s
```

`/data` is kept in `run/data.img`. It is made from the pre-booted template on the first start, so your changes stay after a restart. Stop with Ctrl-C, which flushes the disks first.

| Variable | Default | Effect |
| --- | --- | --- |
| `CPUS` | `4` | Guest CPUs |
| `MEM` | `2048` | Guest memory in MiB (the browser page uses 1024) |
| `HTTP_PORT` | `8790` | Port of the web viewer |
| `ADB_PORT` | `15555` | Host port for adb (127.0.0.1 only) |
| `ADB_SECURE` | unset | `1` sets `ro.adb.secure=1` (adb keys and the "Allow USB debugging?" prompt) |

Logs: `run/node-boot.log` (runner) and `run/node-console.log` (guest console).

### Web viewer

Open `http://localhost:8790/`. The server listens on all interfaces, so the same port also works from your local network or Tailscale.

- Click to tap, drag to swipe. The Back, Home and Recents buttons send keys.
- Frames are PNG images over HTTP long polling: the page sends the CRC32 of the last frame, and the server answers when the pixels change.
- HTTP endpoints: `GET /frame.png?seq=<crc>`, `POST /tap?x=&y=` (0..1), `POST /swipe?x1=&y1=&x2=&y2=&ms=`, `POST /key?code=<Linux key code>`, `POST /exec` (shell command as the body, root in the guest; add `?android=1` to run it in Android's namespaces), `GET /status`.

**Warning:** the viewer has no password. Anyone who can open the port can control the device and run root commands in the guest.

### adb

```sh
adb connect 127.0.0.1:15555
adb -s 127.0.0.1:15555 shell
```

How it works:

1. The runner listens on `127.0.0.1:15555`. Each connection opens `vm.connect(5555)`, a TCP connection to the guest's loopback over vsock. The guest network is not used.
2. Android shares the guest's network stack, so `adbd` on port 5555 receives the connection.
3. After `sys.boot_completed=1`, the runner sets `service.adb.tcp.port=5555`, starts `adbd` through init, and adds your `~/.android/adbkey.pub` to `/data/misc/adb/adb_keys`.

The runner changes its copy of `docker/android-init.sh` before it pushes it into the guest. The file in this repository is not changed:

- **adbd fix:** the missing-binary pass in `android-init.sh` replaces services whose binary is missing with `/system/bin/true`. `init.usb.rc` names `/system/bin/adbd`, and the real binary is in the adbd APEX, so `adbd` was always stubbed. The runner skips `/system/bin/adbd` in that pass. Then init runs the real `adbd` and makes `/dev/socket/adbd`, which the debugging prompt needs. If init's `adbd` does not stay up, the runner starts `adbd` with `setsid` instead.
- **`ADB_SECURE=1`:** adds `ro.adb.secure=1` to a bound copy of `vendor/build.prop`, the same way `android-init.sh` changes `ro.zygote`.

With `ADB_SECURE=1`, a key in `adb_keys` connects at once. A new key shows `unauthorized`, and Android shows "Allow USB debugging?" after you unlock the screen. Without it, the image is `userdebug` with `ro.adb.secure` unset, so adb needs no key.

### Limits in Node

- Node has no WebGL, so Android draws in software (Mesa llvmpipe) on the emulated guest CPUs. In the browser, it draws through virgl on WebGL 2 (the GPU).
- Measured on an M4 Pro: the Settings list draws about 6-16 fps, and the launcher's app drawer about 1 fps. A cold start of Settings takes about 11 s. The viewer showed every frame Android drew, and it did not change app start times.
- `agent-device snapshot` fails on this image ("Android snapshot helper output could not be parsed"). Screenshots and coordinate taps work.

---

# <img src="web/favicon.svg" alt="" width="36" height="36" align="absmiddle"> Undroid

Android 13, in the tab. [LineageOS 20](https://lineageos.org/) runs on a Linux kernel compiled to WebAssembly, with its own display. Nothing is streamed from a server.

**[Try it](https://undroid.dev)**

Made by [@KamilPyc](https://x.com/KamilPyc). The kernel in the browser is [unkernel](https://unkernel.dev) by [@_pi0_](https://x.com/_pi0_).

A current Chrome, Edge, Firefox or Safari. The page needs WebGL 2 and cross-origin isolation, which this server sets. There are no Google apps and no Google Play, and 32-bit APKs do not run.

## Run it

Node 24 or newer.

```sh
npm install
npm run fetch-alpine
npm run dev
```

The page is at <http://127.0.0.1:8788/>. `fetch-alpine` downloads the Alpine image this version of unkernel publishes and puts it in `distros/`. The filename is pinned in `web/android.js`.

Booting Android also needs the kernel and the system images. Those are built, and they are not in this repo. `npm run dev` prints whichever of these are missing:

| file | where |
| --- | --- |
| `kernel.wasm`, `base.cpio` | `run/` |
| `system.img`, `vendor.img` | `run/` |
| `data-preboot-10.kwsparse.gz` | `run/` |
| `alpine.erofs` | `distros/` |

How to build the kernel and the Waydroid images is [docker/README.md](docker/README.md). The kernel patches are `patches/kernel/` and `patches/unkernel/`. When the images exist, copy them into `run/` and start the server again.

`/data` stays in the browser (OPFS, or IndexedDB in a private window), so the phone you set up is the one that comes back. On localhost the guest has no network.

`UNDROID_OPEN=0` serves without opening a browser. `UNDROID_PORT` changes the port.

### The page

| query | |
| --- | --- |
| `cpus=2` or `cpus=4` | vCPUs. Default 4. |
| `mem=1024` or `mem=2048` | guest RAM in MiB. Default 1024. |
| `net=0` | do not attach a network relay |
| `wayland=0` | scan out through KMS instead of Wayland |
| `idle=1` | draw the page and do not boot |

## What is in the box

`web/` is the page. It boots unkernel with the Android kernel, an Alpine initramfs, read-only `system.img` and `vendor.img`, and a writable `/data` disk filled from a small template on the first boot. The scripts in `docker/` are copied into the guest and start Android: init, graphics, the network, the WebView installer. The display is WebGL (virgl). When the vendor image contains [wland](https://github.com/pithings/wland), frames go over Wayland instead.

The images are Waydroid's LineageOS 20 builds. Those are redistributable. The Google system image is not, and this project does not use it.

## License

MIT, for the page, the scripts and the worker. See [LICENSE](LICENSE).

The patches under `patches/kernel/` are changes to the Linux kernel, which is GPL-2.0-only. [unkernel](https://github.com/pithings/unkernel) is MIT and GPL-2.0-only. [wland](https://github.com/pithings/wland) is MPL-2.0 AND MIT. LineageOS and the packages inside the images keep their own licenses.

Android is a trademark of Google LLC. LineageOS is a trademark of the LineageOS Project.
