# Roman Image Explorer

Browse, zoom, re-stretch and measure the images NASA releases from the
Nancy Grace Roman Space Telescope.

The server checks NASA every 30 minutes, downloads the images into a local
cache and serves a browser app with a WebGL viewer and analysis tools.

## Run it on your computer

```bash
scripts/run-local.sh          # http://localhost:8130/  (Ctrl+C stops)
scripts/run-local.sh open     # same, and opens your browser
scripts/run-local.sh sync     # ask the running server to check NASA now
scripts/run-local.sh clean    # delete the downloaded images (data/)
```

Needs Node.js 20 or newer. There are no npm dependencies and no build step.

## Deploy to the VPS (K3S)

```bash
scripts/deploy-k3s.sh         # check → build → push → deploy → status
scripts/deploy-k3s.sh check   # only verify the site's files
scripts/deploy-k3s.sh run     # preview the container on http://127.0.0.1:8131/
scripts/deploy-k3s.sh status  # pods, service and the site's health report
scripts/deploy-k3s.sh logs
scripts/deploy-k3s.sh tunnel  # the Cloudflare Tunnel rule to add
```

Where to deploy is kept out of the repository. Copy
`scripts/deploy.env.example` to `scripts/deploy.env` (git-ignored) and fill in
the registry, the VPS address and user, and the public host name. The site is
deployed to the namespace `nasaroman-web` on NodePort `32130` (`NODE_PORT=`);
`scripts/deploy-k3s.sh tunnel` prints the Cloudflare Tunnel rule to add.

The pod keeps its image cache in an `emptyDir` volume. After a restart it
re-reads the catalogue from NASA (about ten seconds) and downloads images
again as they are viewed.

## Where the images come from

| Source | What it holds | API |
|--------|---------------|-----|
| science.nasa.gov | The telescope's released images and their close-up crops, commissioning frames, visualisations | `https://science.nasa.gov/wp-json/wp/v2/media?search=roman` |
| images.nasa.gov  | Mission photography: integration, launch, events | `https://images-api.nasa.gov/search?q=Roman Space Telescope` |

`server/catalog.js` reads both, drops thumbnails, video placeholders and
duplicates, and sorts every image into one of four collections:
telescope observations, commissioning, visualisations, mission photography.
If one source is down, its previously saved images stay in the catalogue.

Images are fetched from NASA on first use and kept in `data/cache/`
(least-recently-used files are removed above `CACHE_MAX_MB`, default 2.5 GB).
Four sizes are used: a thumbnail, a 2048 px viewing size, a 4096 px size that
loads automatically when you zoom in, and the full-resolution original on
request.

## What the viewer does

- **Zoom and pan**: scroll, pinch, drag, keyboard. A navigator shows where you are.
- **Adjust**: black/white point with a live histogram, transfer function
  (linear, square root, log, asinh, histogram equalisation), gamma, brightness,
  contrast, saturation, single channels, colour maps, negative, sharpening and
  an edge map. *Compare* splits the view against the original.
- **Analyse**: pixel readout, region statistics, line profiles with FWHM,
  point-source detection with centroids, flux and FWHM, CSV export, optional
  angular scale.

Released images are processed 8-bit colour composites. The measurements are
relative display values, not calibrated fluxes; the app says so where it
matters. Calibrated data lives in the Roman archive at MAST.

## Layout

```
server/server.js     HTTP server, image cache, sync schedule
server/catalog.js    NASA API clients and classification
public/              the site (plain HTML, CSS and ES modules)
scripts/             run-local.sh, deploy-k3s.sh
deploy/k3s/          namespace, deployment, service, kustomization
Dockerfile
```

Server settings (environment): `PORT` (8130), `HOST`, `DATA_DIR` (`./data`),
`SYNC_INTERVAL_MIN` (30), `CACHE_MAX_MB` (2560), `PREFETCH=0` to skip the
background download of thumbnails.

Imagery and captions courtesy of NASA. This is an independent viewer, not
affiliated with or endorsed by NASA.
