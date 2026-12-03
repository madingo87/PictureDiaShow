# PictureDiaShow

A local-network photo slideshow for a Samsung TV, served **entirely by a Docker
container on a Raspberry Pi**. The TV uses its existing browser. A phone or PC on
the same network controls the running slideshow through a settings page.

```text
SSD on FRITZ!Box 7530 -- SMB, read-only --> Raspberry Pi / Docker
                                          |-- /slideshow --> TV browser
                                          `-- /settings  --> phone browser
```

No TV app installation, Developer Mode, Samsung account, certificates, cloud,
external fonts, analytics, or internet connection is needed during operation.
Internet is needed initially to install Docker and build the image. The original
Windows/WPF application in `PictureDiaShow/` is unchanged.

## Features

- JPEG/JPG and PNG, including Unicode filenames and optional subfolders.
- Shuffle without repeats until every photo has been visited; no immediate repeat
  at a cycle boundary when there is more than one photo.
- Pause/resume, previous/next, bounded playback history, and next-image preloading.
- Phone settings: folder browser, subfolders, 1/2/3/5/7/10 second delay, and path overlay.
  Use **Speichern & anwenden**; the TV checks for changes every second. Delay changes
  reset the current timer. Folder changes rebuild the shuffle; pause remains paused.
- **The NAS path including filename stays visible along the bottom by default.**
  It can be hidden from the settings page. Long paths wrap.
- Images are oriented using EXIF, fitted without cropping, and prepared up to
  1920×1080. Transparent PNGs use a black background. Originals are never modified.
- Separate persistent settings and LRU image cache volumes (1 GiB default),
  paginated library loading, and background scanning.
- German interface. One shared configuration for all open slideshow pages; each
  viewer has its own shuffle and pause state.

## 1. Prepare the Raspberry Pi

Use a Pi 4 or 5 with **64-bit Raspberry Pi OS** (`uname -m` should report `aarch64`).
Install Docker Engine and its Compose plugin using the [official instructions](https://docs.docker.com/engine/install/debian/).
Then verify:

```sh
docker version
docker compose version
sudo apt update
sudo apt install cifs-utils
```

Examples assume the project is copied to `/opt/PictureDiaShow`. Use `sudo docker`
if your user does not have Docker access. Reserve the Pi's LAN IP in the FRITZ!Box
so the TV shortcut stays valid. Ethernet from Pi to router is recommended; the TV
can remain on Wi-Fi. Devices must be on the home network, not an isolated guest WLAN.

## 2. Mount FRITZ!NAS read-only

In FRITZ!Box settings, enable storage/NAS access over SMB and create a dedicated
FRITZ!Box user with **read-only NAS access** to the pictures. Current FRITZ!OS with
SMB 3 is recommended; do not enable SMB 1. The share is usually
`//fritz.box/FRITZ.NAS`; verify its name and the SSD directory in your router.

Keep the credentials on the Pi, outside this repository and Docker image:

```sh
sudo mkdir -p /mnt/fritz
sudo install -d -m 755 /etc/samba
sudo install -m 600 /dev/null /etc/samba/fritz-photos.credentials
sudoedit /etc/samba/fritz-photos.credentials
```

File contents (replace the values, with no quotes):

```ini
username=YOUR_READ_ONLY_NAS_USER
password=YOUR_NAS_PASSWORD
```

Add this **single line** to `/etc/fstab` using `sudoedit /etc/fstab`:

```fstab
//fritz.box/FRITZ.NAS /mnt/fritz cifs credentials=/etc/samba/fritz-photos.credentials,vers=3.0,ro,uid=10001,gid=10001,file_mode=0440,dir_mode=0550,nosuid,nodev,noexec,_netdev,nofail,x-systemd.automount,x-systemd.mount-timeout=30s,soft,echo_interval=15 0 0
```

Activate and inspect the mount:

```sh
sudo systemctl daemon-reload
sudo mount /mnt/fritz
ls /mnt/fritz
findmnt -T /mnt/fritz -t cifs
```

Replace `SSD/Bilder` below with the actual SSD and picture-folder names. The host
mount and file modes let the container's UID/GID **10001:10001** read photos without
giving it access to the NAS password. A read-only Docker bind mount adds another
layer of protection.

## 3. Start the Docker application

```sh
cd /opt/PictureDiaShow
cp .env.example .env
nano .env
```

Set these to your real paths and reserved LAN address:

```dotenv
PHOTO_SOURCE=/mnt/fritz/SSD/Bilder
PHOTO_DISPLAY_ROOT=//fritz.box/FRITZ.NAS/SSD/Bilder
BIND_ADDRESS=192.168.178.30
PORT=8080
CACHE_LIMIT_MB=1024
```

`PHOTO_SOURCE` is the existing host directory mounted into the container.
`PHOTO_DISPLAY_ROOT` is its matching NAS location shown on the TV. It is a display
label, not a second connection. Prefer forward slashes; spaces in values are
supported. Do not select the whole share if only a subtree should be browsable.

The NAS **must be mounted before creating the container**:

```sh
findmnt -T /mnt/fritz/SSD/Bilder -t cifs
docker compose config --quiet
docker compose build
docker compose up -d --wait
docker compose ps
docker compose logs --tail=50 slideshow
```

Open these URLs, replacing the IP if necessary:

| Device | URL |
| --- | --- |
| TV browser | `http://192.168.178.30:8080/slideshow` |
| Smartphone/PC settings | `http://192.168.178.30:8080/settings` |
| Process health | `http://192.168.178.30:8080/health` |

The application has no login and is intended for your **trusted home LAN**. Bind
to the Pi's LAN address, do not forward its port or expose it through a public
reverse proxy, and keep it off untrusted networks. Any device that can reach it
can browse the configured photo root and change the slideshow settings.

## 4. Set up the TV browser

Open `/slideshow`, use the **Vollbild** button, and create your browser shortcut.
The button uses the standard browser fullscreen API after a click. If the TV
browser does not support it, it displays a message to use the browser's own
fullscreen option. Browser toolbars cannot be forcibly hidden by the page.

Photos fill the available viewport. Controls fade after five seconds and reappear
on mouse movement, touch, keyboard input, or focus. Buttons remain visible while
focused. Use the remote's browser pointer to click the on-screen controls. When
the browser forwards ordinary key events, Left/Right changes photos and
Space/Enter pauses. Playback/color/Home/Back keys remain controlled by the TV;
this site does not use Samsung/Tizen-specific APIs.

Check the TV's sleep timer, automatic power-off, and screensaver settings manually
for long sessions. A normal webpage cannot guarantee preventing TV sleep. Exact
fullscreen, remote, and screensaver behavior must be checked on the actual
GU55AU8079UXZG; it has not been tested on that hardware here.

On the phone, browse into a folder, tap **Diesen Ordner wählen**, adjust the
settings, then **Speichern & anwenden**. Browsing alone does not change the active
folder. Use **Bilder neu einlesen** after adding/deleting photos; library contents
are refreshed at startup, selection changes, or explicit refresh rather than by
continuously scanning the NAS. A changed image is regenerated on its next access.

## Startup, recovery, and updates

The container uses `restart: unless-stopped`. For reliable NAS ordering after a Pi
reboot, install the supplied **host-side Compose launcher**. It starts this stack;
the application itself still runs entirely inside Docker:

```sh
sudo cp deploy/picturediashow.service.example /etc/systemd/system/picturediashow.service
sudoedit /etc/systemd/system/picturediashow.service
sudo systemctl daemon-reload
sudo systemctl enable --now picturediashow.service
```

Adjust the working directory and both NAS paths in the example before enabling.
It requires the NAS mount and checks it is CIFS before recreating this container.
The recreation also corrects any early Docker autostart that bound an unmounted
directory. It does not modify the Docker daemon or other services.

If the NAS disconnects, the settings page stays available. A failed library scan
is retried every ten seconds; for failed image loads, use **Erneut versuchen** or
**Bilder neu einlesen** after the NAS returns. Failed images are skipped, with a
bounded timeout and no tight retry loop. The current picture remains visible
while a new selection loads. Empty selections show an explanation.

If you unmount/remount the NAS on the host, recreate the container to bind the new
mount; simply restarting it is not sufficient with private bind propagation:

```sh
findmnt -T /mnt/fritz/SSD/Bilder -t cifs
docker compose up -d --force-recreate --wait
```

The `/health` endpoint checks the server process, not NAS availability. An
unavailable NAS is reported separately by `/api/status`, so it does not prevent
opening settings or cause a container restart loop. Docker does not automatically
restart a merely unhealthy container; inspect logs if the process health fails.

After updating the source, rebuild and recreate:

```sh
docker compose build
docker compose up -d --wait
```

Settings and cache survive container replacement. **Do not use `docker compose
down -v` unless you intend to delete those volumes.** Changed frontend assets may
require reloading the TV page after an update.

For fully offline restarts, keep the built image locally. To move it to another
64-bit Pi without a registry, use `docker save picturediashow:local -o
picturediashow.tar` and `docker load -i picturediashow.tar`, then start with
`docker compose up -d --no-build --pull never`. Preparing that image initially
requires internet; running it does not.

## Development and verification

Python 3.12+ and Node.js 18+ (Node is for tests only):

```sh
python -m venv .venv
# Linux/macOS:
. .venv/bin/activate
# Windows PowerShell instead:
# .\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
python -m unittest discover -s tests -v
node --test tests/*.test.cjs
```

To run outside Docker for development, set `PHOTO_ROOT` to a test picture folder,
`PHOTO_DISPLAY_ROOT` to its display label, `DATA_DIR` and `CACHE_DIR` to writable
local directories, then run `python -m server`. It listens on port 8080. Docker
remains the intended deployment.

Tests cover settings persistence and validation, stale-edit conflicts, path
boundaries, Unicode filenames, pagination, missing storage, corrupt/deleted files,
EXIF rotation, transparent PNGs, cache invalidation/eviction, shuffle/history, and
live browser behavior. Symlink tests skip on Windows when symlink creation is not
permitted; run them on the Pi/Linux as well.

Before relying on the TV, check a normal folder, portrait pictures, long paths,
pause/next/previous, phone changes during playback, several hours of viewing, Pi
reboot, NAS disconnection/recovery, and startup/playback/settings access with the
WAN blocked but the home LAN available.

## HTTP interface

| Endpoint | Purpose |
| --- | --- |
| `GET /api/settings` | Current `folder`, `recursive`, `delay`, `show_path`, and opaque `revision` |
| `PUT /api/settings` | Save all four settings plus the current revision; stale revisions return 409 |
| `GET /api/folders?path=…` | Immediate child folders, relative to the configured photo root |
| `GET /api/status` | Settings, scan generation/progress, count, and source errors |
| `GET /api/library?offset=0&limit=500&generation=…` | Snapshot-paginated image list; changed generations return 409 |
| `POST /api/library/refresh` | Start/coalesce a background rescan; JSON body `{}` |
| `GET /api/images/<id>` | Prepared JPEG for a photo in the current selection |

Writes require JSON and reject cross-origin browser requests. All frontend
resources are same-origin. Folder paths are root-relative, forward-slash paths;
absolute paths, traversal, and symlinks escaping the root are rejected. The image
cache validates the original file before serving a cached copy.
