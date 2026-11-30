#!/usr/bin/env bash
# Released versions are immutable: decide whether ${IMAGE}:${TAG} may be published.
# Asks the registry over HTTP (not Docker CLI message text):
#   404           -> absent, writes "mode=publish" to $GITHUB_OUTPUT, exit 0
#   200 / other   -> fail closed (exit 1) with a message; recovery is manual by design
# Env: IMAGE (ghcr.io/owner/name), TAG, GH_TOKEN, GITHUB_ACTOR, GITHUB_OUTPUT, RUNNER_TEMP
set -euo pipefail

: "${IMAGE:?}" "${TAG:?}" "${GH_TOKEN:?}" "${GITHUB_ACTOR:?}" "${GITHUB_OUTPUT:?}" "${RUNNER_TEMP:?}"

[[ "$IMAGE" =~ ^ghcr\.io/[a-z0-9._-]+/[a-z0-9._/-]+$ ]] || {
  echo "::error::Invalid image name: ${IMAGE}"
  exit 1
}
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] || {
  echo "::error::Invalid release tag: ${TAG}"
  exit 1
}

name="${IMAGE#ghcr.io/}"
headers="${RUNNER_TEMP}/headers.txt"

reg_token=$(curl -sS --fail --max-time 30 -u "${GITHUB_ACTOR}:${GH_TOKEN}" \
  "https://ghcr.io/token?service=ghcr.io&scope=repository:${name}:pull" | jq -er .token)

status=$(curl -sS --max-time 30 -o /dev/null -D "$headers" -w '%{http_code}' \
  -H "Authorization: Bearer ${reg_token}" \
  -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
  "https://ghcr.io/v2/${name}/manifests/${TAG}")

case "$status" in
  404)
    echo "mode=publish" >> "$GITHUB_OUTPUT"
    exit 0
    ;;
  200)
    digest=$(tr -d '\r' < "$headers" | awk 'tolower($1)=="docker-content-digest:" {print $2}')
    if [[ ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
      echo "::error::${IMAGE}:${TAG} already exists and the registry returned no valid digest; released versions are immutable"
      exit 1
    fi
    echo "::error::${IMAGE}:${TAG} already exists (${digest}); released versions are immutable. If an earlier run pushed the image but failed to attest it, a maintainer must recover by hand: run 'gh attestation verify oci://${IMAGE}@${digest} --repo <owner>/parishcrm'; if it has no attestation and you confirm the image was built from the tagged commit, attest that digest manually."
    exit 1
    ;;
  *)
    echo "::error::Could not check ${IMAGE}:${TAG}: registry returned HTTP ${status}"
    exit 1
    ;;
esac
