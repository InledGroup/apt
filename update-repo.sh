#!/bin/bash
set -e

# Configuration
DISTRIBUTION="${DISTRIBUTION:-stable}"
REPO_NAME="inled-repo"
if [ "$DISTRIBUTION" != "stable" ]; then
    REPO_NAME="inled-repo-$DISTRIBUTION"
fi
COMPONENT="main"
GPG_KEY_ID="repo@inled.es"

# Extract the actual GPG fingerprint for this key
get_gpg_fingerprint() {
    gpg --list-keys --with-colons "$1" 2>/dev/null | grep '^fpr:' | head -1 | cut -d: -f10
}

GPG_FINGERPRINT=$(get_gpg_fingerprint "$GPG_KEY_ID")
if [ -z "$GPG_FINGERPRINT" ]; then
    echo "ERROR: GPG key '$GPG_KEY_ID' not found in keyring. Export or generate it first."
    exit 1
fi
echo "Using GPG key: $GPG_KEY_ID (fingerprint: $GPG_FINGERPRINT)"

# Ensure directories
mkdir -p .aptly public

# Loop through all distributions to sync and publish/update them together.
# This ensures Cloudflare Pages deployment always gets a complete set of files for all branches.
for dist in stable unstable forky rolling; do
    dist_repo="inled-repo"
    if [ "$dist" != "stable" ]; then
        dist_repo="inled-repo-$dist"
    fi

    # Initialize repository if needed
    if ! aptly -config=aptly.conf repo show "$dist_repo" > /dev/null 2>&1; then
        echo "Creating repository $dist_repo..."
        aptly -config=aptly.conf repo create -comment="Inled APT Repository ($dist)" -distribution="$dist" -component="$COMPONENT" "$dist_repo"
    fi

    # Purge old versions that are no longer in current_assets.txt or incoming/
    if [ -f "current_assets.txt" ] && [ -s "current_assets.txt" ]; then
        echo "🧹 Checking for stale packages in $dist_repo against current_assets.txt..."
        aptly -config=aptly.conf repo show -with-packages "$dist_repo" 2>/dev/null | grep -A 999999 "Packages:" | tail -n +2 | sed 's/^[[:space:]]*//' | while read -r pkg_spec; do
            if [ -n "$pkg_spec" ]; then
                pkg_name=$(echo "$pkg_spec" | cut -d'_' -f1)
                pkg_version=$(echo "$pkg_spec" | cut -d'_' -f2)
                pkg_arch=$(echo "$pkg_spec" | cut -d'_' -f3)
                
                filename="${pkg_name}_${pkg_version}_${pkg_arch}.deb"
                
                if ! grep -Fxq "$filename" current_assets.txt && [ ! -f "incoming/$filename" ]; then
                    echo "🗑️ Stale package $filename not found in active release assets or incoming. Purging from $dist_repo..."
                    aptly -config=aptly.conf repo remove "$dist_repo" "Name (= $pkg_name), Version (= $pkg_version), Architecture (= $pkg_arch)" || true
                fi
            fi
        done
    fi

    # Download active deb packages for this distribution that are missing from $dist_repo and incoming
    if [ -f "current_assets.txt" ]; then
        base_release_url="${RELEASE_URL:-https://github.com/InledGroup/apt/releases/download/packages}"
        indexed_pkg_specs=""
        if aptly -config=aptly.conf repo show "$dist_repo" >/dev/null 2>&1; then
            indexed_pkg_specs=$(aptly -config=aptly.conf repo show -with-packages "$dist_repo" 2>/dev/null | grep -A 999999 "Packages:" | tail -n +2 | sed 's/^[[:space:]]*//' || true)
        fi

        while IFS= read -r asset; do
            [ -n "$asset" ] || continue
            if [[ "$asset" == *.deb ]]; then
                asset_dist="stable"
                if [[ "$asset" == *"deb14"* ]]; then
                    asset_dist="forky"
                elif [[ "$asset" == *"rolling"* ]]; then
                    asset_dist="rolling"
                elif [[ "$asset" == *"unstable"* ]]; then
                    asset_dist="unstable"
                fi

                if [ "$asset_dist" = "$dist" ]; then
                    pkg_stem="${asset%.deb}"
                    pkg_name=$(echo "$pkg_stem" | cut -d'_' -f1)
                    pkg_version=$(echo "$pkg_stem" | cut -d'_' -f2)
                    pkg_arch=$(echo "$pkg_stem" | cut -d'_' -f3)

                    if [ ! -f "incoming/$asset" ]; then
                        if ! echo "$indexed_pkg_specs" | grep -Fxq "${pkg_name}_${pkg_version}_${pkg_arch}"; then
                            echo "📥 Downloading active Debian package missing from $dist_repo: $asset..."
                            if ! wget -q "$base_release_url/$asset" -O "incoming/$asset"; then
                                echo "⚠️ Failed to download $base_release_url/$asset"
                                rm -f "incoming/$asset"
                            fi
                        fi
                    fi
                fi
            fi
        done < current_assets.txt
    fi

    # Add matching packages from 'incoming' that belong to this distribution
    matching_debs=()
    shopt -s nullglob
    for deb in incoming/*.deb; do
        filename=$(basename "$deb")
        if [ "$dist" = "unstable" ]; then
            if [[ "$filename" == *"unstable"* ]] || [[ "$filename" == *"rolling"* ]]; then
                matching_debs+=("$deb")
            elif [ "$DISTRIBUTION" = "unstable" ]; then
                matching_debs+=("$deb")
            fi
        elif [ "$dist" = "forky" ]; then
            if [[ "$filename" == *"deb14"* ]]; then
                matching_debs+=("$deb")
            fi
        elif [ "$dist" = "rolling" ]; then
            if [[ "$filename" == *"rolling"* ]]; then
                matching_debs+=("$deb")
            fi
        else # stable
            if [[ "$filename" != *"deb14"* ]] && [[ "$filename" != *"rolling"* ]] && [[ "$filename" != *"unstable"* ]]; then
                matching_debs+=("$deb")
            fi
        fi
    done
    shopt -u nullglob

    if [ "$dist" = "stable" ]; then
        echo "Purging any leaked unstable packages from $dist_repo..."
        aptly -config=aptly.conf repo remove "$dist_repo" 'Version (~ *unstable*)' || true
    fi

    if [ ${#matching_debs[@]} -gt 0 ]; then
        # Purge existing versions of the matching packages from the repo first
        for deb in "${matching_debs[@]}"; do
            pkg_name=$(dpkg-deb -f "$deb" Package 2>/dev/null || echo "")
            if [ -n "$pkg_name" ]; then
                echo "Purging old versions of $pkg_name from $dist_repo..."
                aptly -config=aptly.conf repo remove "$dist_repo" "Name (= $pkg_name)" || true
            fi
        done

        echo "Syncing matching packages with $dist_repo..."
        aptly -config=aptly.conf repo add -force-replace "$dist_repo" "${matching_debs[@]}"
    fi

    # Publish or update this distribution
    if ! aptly -config=aptly.conf publish list | grep -q "$dist"; then
        echo "Publishing distribution '$dist' for first time..."
        aptly publish repo -config=aptly.conf -distribution="$dist" "$dist_repo" filesystem:public:
    else
        echo "Updating publication for distribution '$dist'..."
        aptly publish update -force-overwrite -config=aptly.conf "$dist" filesystem:public:
    fi
done

# Cleanup Aptly DB to keep cache lightweight
echo "Cleaning up unreferenced Aptly DB entries..."
aptly -config=aptly.conf db cleanup || true

# Patch Packages files to point to release URL, then regenerate Release signatures
if [ -n "$RELEASE_URL" ]; then
    echo "Patching Packages files to point to $RELEASE_URL..."
    python3 patch-packages.py public "$RELEASE_URL"
fi

# Always regenerate Release signatures
find public/dists -name "Release" | while read release_file; do
    dir=$(dirname "$release_file")
    rm -f "$dir/InRelease" "$dir/Release.gpg"
    gpg --batch --yes --armor --detach-sign --default-key "$GPG_FINGERPRINT" -o "$dir/Release.gpg" "$release_file"
    gpg --batch --yes --armor --clearsign --default-key "$GPG_FINGERPRINT" -o "$dir/InRelease" "$release_file"
done

# Remove local pool (served from GitHub Releases)
if [ -n "$RELEASE_URL" ]; then
    rm -rf public/pool
fi

# Export public key
if gpg --armor --export "$GPG_FINGERPRINT" > public/archive.key 2>/dev/null; then
    echo "Public key exported to public/archive.key"
else
    echo "ERROR: Failed to export GPG key"
    exit 1
fi

# Ensure skills directory
mkdir -p public/skills
if [ -d "skills" ]; then
    cp -r skills/* public/skills/
fi

# Update RPM and Arch repos
if [ -f "./update-rpm-repo.sh" ]; then
    GPG_FINGERPRINT="$GPG_FINGERPRINT" bash ./update-rpm-repo.sh
fi
if [ -f "./update-pacman-repo.sh" ]; then
    GPG_FINGERPRINT="$GPG_FINGERPRINT" bash ./update-pacman-repo.sh
fi

# Generate directory indexes
echo "Generating directory indexes..."
python3 generate-indexes.py public

# Generate HTML and packages.json
if [ -f "index.html.template" ]; then
    echo "Generating web and metadata..."
    python3 generate-web-index.py "$RELEASE_URL" "$GPG_FINGERPRINT"
fi

# Build _redirects atomically
REDIRECTS_FILE="public/_redirects"
REDIRECTS_TMP="${REDIRECTS_FILE}.tmp"

# Start fresh
: > "$REDIRECTS_TMP"

# If patch-packages.py already wrote redirects, include them
if [ -n "$RELEASE_URL" ] && [ -f "$REDIRECTS_FILE" ]; then
    cat "$REDIRECTS_FILE" >> "$REDIRECTS_TMP"
fi

# Generate redirects for all active RPM and Arch packages from current_assets.txt + incoming
emit_arch_redirects() {
    local asset="$1"
    local rel_url="$2"
    echo "/arch/$asset $rel_url/$asset 302" >> "$REDIRECTS_TMP"
    echo "/arch/x86_64/$asset $rel_url/$asset 302" >> "$REDIRECTS_TMP"
    echo "/arch/aarch64/$asset $rel_url/$asset 302" >> "$REDIRECTS_TMP"
    echo "/arch/stable/x86_64/$asset $rel_url/$asset 302" >> "$REDIRECTS_TMP"
    echo "/arch/stable/aarch64/$asset $rel_url/$asset 302" >> "$REDIRECTS_TMP"
    echo "/arch/unstable/x86_64/$asset $rel_url/$asset 302" >> "$REDIRECTS_TMP"
    echo "/arch/unstable/aarch64/$asset $rel_url/$asset 302" >> "$REDIRECTS_TMP"
    if [[ "$asset" != *.sig ]]; then
        echo "/arch/$asset.sig $rel_url/$asset.sig 302" >> "$REDIRECTS_TMP"
        echo "/arch/x86_64/$asset.sig $rel_url/$asset.sig 302" >> "$REDIRECTS_TMP"
        echo "/arch/aarch64/$asset.sig $rel_url/$asset.sig 302" >> "$REDIRECTS_TMP"
        echo "/arch/stable/x86_64/$asset.sig $rel_url/$asset.sig 302" >> "$REDIRECTS_TMP"
        echo "/arch/stable/aarch64/$asset.sig $rel_url/$asset.sig 302" >> "$REDIRECTS_TMP"
        echo "/arch/unstable/x86_64/$asset.sig $rel_url/$asset.sig 302" >> "$REDIRECTS_TMP"
        echo "/arch/unstable/aarch64/$asset.sig $rel_url/$asset.sig 302" >> "$REDIRECTS_TMP"
    fi
}

if [ -f "current_assets.txt" ]; then
    while IFS= read -r asset; do
        [ -n "$asset" ] || continue
        if [[ "$asset" == *.rpm ]]; then
            echo "/rpm/$asset $RELEASE_URL/$asset 302" >> "$REDIRECTS_TMP"
        elif [[ "$asset" == *.pkg.tar.* ]]; then
            emit_arch_redirects "$asset" "$RELEASE_URL"
        fi
    done < current_assets.txt
fi

shopt -s nullglob
for rpm_file in incoming/*.rpm; do
    filename=$(basename "$rpm_file")
    echo "/rpm/$filename $RELEASE_URL/$filename 302" >> "$REDIRECTS_TMP"
done
for pkg_file in incoming/*.pkg.tar.*; do
    filename=$(basename "$pkg_file")
    emit_arch_redirects "$filename" "$RELEASE_URL"
done
shopt -u nullglob

# Deduplicate and sort redirects
sort -u "$REDIRECTS_TMP" > "$REDIRECTS_FILE"
rm -f "$REDIRECTS_TMP"

# Create _headers for Cloudflare Pages
cat <<EOF > public/_headers
/*
  Access-Control-Allow-Origin: *
  Cache-Control: public, max-age=0, must-revalidate
/dists/*
  Content-Type: text/plain; charset=utf-8
/pool/*
  Content-Type: application/vnd.debian.binary-package
/rpm/*
  Content-Type: application/x-rpm
/arch/*
  Content-Type: application/zstd
/skills/*.md
  Content-Type: text/markdown; charset=utf-8
EOF

echo "Repository updated successfully."
