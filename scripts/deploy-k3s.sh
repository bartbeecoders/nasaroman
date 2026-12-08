#!/bin/bash
set -euo pipefail

#===============================================================================
# Roman Image Explorer - K3S Deployment Script (Podman)
#===============================================================================
# Packs the site (server/ + public/) into a Node image, pushes it and deploys
# it to K3S on the VPS. There is no build step and there are no npm
# dependencies: what is in server/ and public/ is what runs.
#
# Architecture (namespace: nasaroman-web):
#   • nasaroman-web  Node server (unprivileged, port 8080). It checks NASA
#                    every 30 minutes, caches the images in an emptyDir volume
#                    (/data, rebuilt after a restart) and serves the site.
#                    NodePort 32130 — Cloudflare Tunnel forwards
#                    https://$PUBLIC_HOST here over HTTP.
#
# Registry:  $REGISTRY  (reuses an existing acr-secret ImagePullSecret —
#            copied into this namespace on first deploy).
#
# Where to deploy is not in this repository: copy scripts/deploy.env.example
# to scripts/deploy.env (git-ignored) and fill in REGISTRY, VPS_IP, VPS_USER
# and PUBLIC_HOST. Environment variables override the file.
#
# Usage:
#   scripts/deploy-k3s.sh [all|check|build|push|deploy|status|logs|run|tunnel]
#
#   all      check → build → push → deploy → status (default)
#   check    the site's files are there, the code parses, every local
#            link resolves and nothing breaks the Content-Security-Policy
#   build    build the image locally with podman
#   push     podman login + push the image
#   deploy   apply the manifests on the VPS and wait for the rollout
#   status   kubectl get on the namespace + the site's own health report
#   logs     tail the server logs
#   run      serve the image locally on http://127.0.0.1:8131 (a preview)
#   tunnel   print the Cloudflare Tunnel ingress rule
#
# Version: the version in package.json + the git sha, -dirty-<time> when there
# are uncommitted changes (or no git repository yet); every image is also
# pushed as :latest. `push` and `deploy` reuse the version of the last `build`
# (override with APP_VERSION=...).
#
# Settings (scripts/deploy.env or environment): REGISTRY, VPS_IP, VPS_USER,
#           PUBLIC_HOST, NODE_PORT, ACR_SECRET_SOURCES,
#           REGISTRY_USER / REGISTRY_PASSWORD (non-interactive login).
#
# Required tools locally: podman, ssh, node (git optional)
#===============================================================================

HOME_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$HOME_DIR"

COMMAND="${1:-all}"

# Private settings: environment first, then scripts/deploy.env.
ENV_FILE="$HOME_DIR/scripts/deploy.env"
if [[ -f "$ENV_FILE" ]]; then
  while IFS='=' read -r key value; do
    [[ "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]] || continue
    value="${value%\"}"; value="${value#\"}"
    [[ -n "${!key:-}" ]] || export "$key=$value"
  done < <(grep -vE '^[[:space:]]*(#|$)' "$ENV_FILE")
fi

REGISTRY="${REGISTRY:-registry.example.com}"
NAMESPACE="nasaroman-web"
APP="nasaroman-web"
IMAGE="$REGISTRY/$APP"
NODE_PORT="${NODE_PORT:-32130}"
PUBLIC_HOST="${PUBLIC_HOST:-roman.example.com}"

VPS_IP="${VPS_IP:-}"
VPS_USER="${VPS_USER:-}"
# Namespaces to copy the registry pull secret from, first match wins.
ACR_SECRET_SOURCES="${ACR_SECRET_SOURCES:-default}"

K8S_DIR="$HOME_DIR/deploy/k3s"
VERSION_FILE="$HOME_DIR/.deploy-k3s.version"

app_version() {
  local base sha
  base="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$HOME_DIR/package.json" 2>/dev/null | head -n1)"
  base="${base:-0.0.0}"
  if sha="$(git -C "$HOME_DIR" rev-parse --short HEAD 2>/dev/null)"; then
    if [[ -n "$(git -C "$HOME_DIR" status --porcelain -- server public Dockerfile package.json 2>/dev/null)" ]]; then
      echo "$base-$sha-dirty-$(date +%Y%m%d%H%M%S)"
    else
      echo "$base-$sha"
    fi
  else
    echo "$base-nogit-$(date +%Y%m%d%H%M%S)"
  fi
}
if [[ -z "${APP_VERSION:-}" ]]; then
  if [[ "$COMMAND" =~ ^(push|deploy)$ && -s "$VERSION_FILE" ]]; then
    APP_VERSION="$(cat "$VERSION_FILE")"
    # Pushing or deploying an image older than the sources ships stale code.
    if [[ -n "$(find "$HOME_DIR/server" "$HOME_DIR/public" "$HOME_DIR/Dockerfile" "$HOME_DIR/package.json" -newer "$VERSION_FILE" -print -quit 2>/dev/null)" ]]; then
      echo "The sources changed after the last build ($APP_VERSION)."
      echo "Run '$0 build' first (or '$0 all'); to ship that older build anyway: APP_VERSION=$APP_VERSION $0 $COMMAND"
      exit 1
    fi
  else
    APP_VERSION="$(app_version)"
  fi
fi

ssh_vps() {
  local cmd="$1"
  ssh -o StrictHostKeyChecking=accept-new "$VPS_USER@$VPS_IP" "bash -lc $(printf %q "$cmd")"
}

KUBECTL_VPS='$([ -r "$HOME/.kube/config" ] && echo "env KUBECONFIG=$HOME/.kube/config kubectl" || echo "sudo k3s kubectl")'
kubectl_vps() {
  ssh_vps "$KUBECTL_VPS $1"
}

need_settings() {
  local name missing=0
  for name in "$@"; do
    if [[ -z "${!name:-}" || "${!name}" == *.example.com ]]; then echo "$name is not set"; missing=1; fi
  done
  if [[ $missing == 1 ]]; then
    echo "Copy scripts/deploy.env.example to scripts/deploy.env and fill it in."
    exit 1
  fi
}
check_build_deps() { command -v podman >/dev/null 2>&1 || { echo "podman not found"; exit 1; }; }
check_remote_deps() {
  command -v ssh >/dev/null 2>&1 || { echo "ssh not found"; exit 1; }
  need_settings VPS_IP VPS_USER
}

# -----------------------------------------------------------------------------
check_site() {
  echo "==> Checking the site"
  local f missing=0
  for f in package.json Dockerfile .containerignore \
           server/server.js server/catalog.js \
           public/index.html public/favicon.svg public/css/app.css \
           public/js/app.js public/js/viewer.js public/js/render.js \
           public/js/analysis.js public/js/charts.js public/js/colormaps.js public/js/util.js \
           deploy/k3s/namespace.yaml deploy/k3s/deployment.yaml deploy/k3s/service.yaml deploy/k3s/kustomization.yaml; do
    [[ -s "$HOME_DIR/$f" ]] || { echo "missing: $f"; missing=1; }
  done
  # What the image is built from must be let through by .containerignore.
  for f in package.json server/ 'server/**' public/ 'public/**'; do
    grep -qxF "!$f" "$HOME_DIR/.containerignore" || { echo ".containerignore keeps $f out of the image"; missing=1; }
  done
  # The code must at least parse.
  if command -v node >/dev/null 2>&1; then
    for f in "$HOME_DIR"/server/*.js "$HOME_DIR"/public/js/*.js; do
      node --check "$f" 2>/dev/null || { echo "syntax error: ${f#"$HOME_DIR"/}"; missing=1; }
    done
  else
    echo "    (node not found: skipping the syntax check)"
  fi
  # Every local src/href in the page must exist (external links and #anchors are skipped).
  while read -r f; do
    [[ -e "$HOME_DIR/public/$f" ]] || { echo "index.html refers to a missing file: $f"; missing=1; }
  done < <(grep -oE '(src|href)="[^"#:]+"' "$HOME_DIR/public/index.html" | sed -E 's/^[a-z]+="//; s/"$//; s/[#?].*//' | sort -u)
  # Every relative import between the scripts must exist.
  while read -r f; do
    [[ -e "$HOME_DIR/public/js/$f" ]] || { echo "a script imports a missing file: js/$f"; missing=1; }
  done < <(grep -ohE "from '\./[^']+'" "$HOME_DIR"/public/js/*.js | sed -E "s/^from '\.\///; s/'$//" | sort -u)
  # The Content-Security-Policy the server sends forbids inline styles and scripts.
  if grep -qE ' style="|<script>|<style' "$HOME_DIR/public/index.html"; then
    echo "index.html has an inline style or script: the CSP in server/server.js blocks it"; missing=1
  fi
  # The manifests and this script must agree on the names.
  grep -q "name: $NAMESPACE" "$K8S_DIR/namespace.yaml" || { echo "namespace.yaml does not define $NAMESPACE"; missing=1; }
  grep -q "image: REGISTRY/$APP\$" "$K8S_DIR/deployment.yaml" || { echo "deployment.yaml does not use REGISTRY/$APP"; missing=1; }
  [[ $missing == 0 ]] || exit 1
  echo "    ok"
}

build_image() {
  check_site
  echo "==> Building $IMAGE:$APP_VERSION"
  podman build --pull=newer \
    -t "$IMAGE:latest" -t "$IMAGE:$APP_VERSION" \
    -f "$HOME_DIR/Dockerfile" "$HOME_DIR"
  echo "$APP_VERSION" > "$VERSION_FILE"
}

push_image() {
  echo "==> Logging into $REGISTRY"
  if [[ -n "${REGISTRY_USER:-}" && -n "${REGISTRY_PASSWORD:-}" ]]; then
    podman login -u "$REGISTRY_USER" --password-stdin "$REGISTRY" <<<"$REGISTRY_PASSWORD"
  else
    podman login "$REGISTRY"
  fi
  echo "==> Pushing $IMAGE"
  podman push "$IMAGE:$APP_VERSION"
  podman push "$IMAGE:latest"
}

# Copy the existing acr-secret from a namespace that has one. Idempotent.
ensure_acr_secret() {
  if kubectl_vps "-n $NAMESPACE get secret acr-secret >/dev/null 2>&1"; then
    return 0
  fi
  local src
  for src in $ACR_SECRET_SOURCES; do
    if kubectl_vps "-n $src get secret acr-secret >/dev/null 2>&1"; then
      echo "==> $NAMESPACE/acr-secret missing; copying from $src/acr-secret"
      ssh_vps "K=$KUBECTL_VPS; \$K -n $src get secret acr-secret -o yaml \
        | sed -e '/namespace:/d' -e '/resourceVersion:/d' -e '/uid:/d' -e '/creationTimestamp:/d' \
        | \$K -n $NAMESPACE apply -f -"
      return 0
    fi
  done
  echo "ERROR: no source acr-secret found; create it with"
  echo "  kubectl -n $NAMESPACE create secret docker-registry acr-secret --docker-server=$REGISTRY --docker-username=<user> --docker-password=<token>"
  exit 1
}

# Refuse to take a NodePort another namespace already uses.
check_node_port() {
  local owner
  owner="$(kubectl_vps "get svc -A -o jsonpath='{range .items[*]}{.metadata.namespace}{\" \"}{.spec.ports[*].nodePort}{\"\\n\"}{end}'" \
    | awk -v p="$NODE_PORT" '{for (i = 2; i <= NF; i++) if ($i == p) print $1}' | head -n1)"
  if [[ -n "$owner" && "$owner" != "$NAMESPACE" ]]; then
    echo "ERROR: NodePort $NODE_PORT is already used by namespace '$owner'. Pick another: NODE_PORT=<port> $0 deploy"
    exit 1
  fi
}

deploy_manifests() {
  echo "==> Deploying $APP $APP_VERSION to $VPS_USER@$VPS_IP (namespace: $NAMESPACE)"
  check_node_port
  ssh_vps "$KUBECTL_VPS apply -f -" < "$K8S_DIR/namespace.yaml"
  ensure_acr_secret
  local tmp
  tmp="$(mktemp -d)"
  cp "$K8S_DIR"/*.yaml "$tmp/"
  sed -i "s|newTag: .*|newTag: \"$APP_VERSION\"|" "$tmp/kustomization.yaml"
  sed -i -E "s|nodePort: *[0-9]+|nodePort: $NODE_PORT|" "$tmp/service.yaml"
  # The manifests name the image without a registry; add ours.
  sed -i "s|REGISTRY/$APP|$IMAGE|g" "$tmp/deployment.yaml" "$tmp/kustomization.yaml"
  tar -C "$tmp" -czf - . | ssh -o StrictHostKeyChecking=accept-new "$VPS_USER@$VPS_IP" \
    "bash -lc $(printf %q "set -e; d=\$(mktemp -d); trap 'rm -rf \$d' EXIT; tar -xzf - -C \$d; $KUBECTL_VPS apply -k \$d")"
  rm -rf "$tmp"
  kubectl_vps "-n $NAMESPACE rollout status deployment/$APP --timeout=180s"
  echo ""
  echo "Deployed $APP $APP_VERSION"
  echo "  • Origin:  http://$VPS_IP:$NODE_PORT/"
  echo "  • Public:  https://$PUBLIC_HOST/  (via Cloudflare Tunnel)"
  echo "  The first check of NASA starts with the pod and takes about ten seconds."
  echo ""
  tunnel_info
}

tunnel_info() {
  cat <<EOT
  Cloudflare Tunnel ingress rule (cloudflared on the VPS), before the catch-all:
    - hostname: $PUBLIC_HOST
      service: http://localhost:$NODE_PORT
  and a CNAME $PUBLIC_HOST -> <tunnel-id>.cfargotunnel.com (cloudflared tunnel route dns <tunnel> $PUBLIC_HOST).

EOT
}

status() {
  kubectl_vps "-n $NAMESPACE get pods,svc,deploy"
  echo ""
  echo "Site health (http://localhost:$NODE_PORT/api/health on the VPS):"
  ssh_vps "curl -fsS -m 5 http://localhost:$NODE_PORT/api/health || echo '  not answering'"
  echo ""
}
logs() { kubectl_vps "-n $NAMESPACE logs deployment/$APP --tail=80" || true; }

run_local() {
  [[ -n "$(podman images -q "$IMAGE:latest" 2>/dev/null)" ]] || build_image
  echo "==> http://127.0.0.1:8131/  (Ctrl+C stops; the cache lives only as long as the container)"
  podman run --rm --read-only --tmpfs /tmp -v /data -p 127.0.0.1:8131:8080 "$IMAGE:latest"
}

main() {
  case "$COMMAND" in
    all)
      check_build_deps; check_remote_deps; need_settings REGISTRY
      build_image; push_image; deploy_manifests; status ;;
    check)   check_site ;;
    build)   check_build_deps; build_image ;;
    push)    check_build_deps; need_settings REGISTRY; push_image ;;
    deploy)  check_remote_deps; need_settings REGISTRY; deploy_manifests ;;
    status)  check_remote_deps; status ;;
    logs)    check_remote_deps; logs ;;
    run)     check_build_deps; run_local ;;
    tunnel)  tunnel_info ;;
    *)
      echo "Unknown command: $COMMAND"
      echo "Usage: $0 [all|check|build|push|deploy|status|logs|run|tunnel]"
      exit 1 ;;
  esac
}

main "$@"
