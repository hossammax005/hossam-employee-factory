#!/data/data/com.termux/files/usr/bin/bash
set -u

# Read-only HOSSAM-X runtime inspection.
# Does not read .env values, WhatsApp credentials, message data, or session files.
# Does not start/stop processes, modify files, fetch code, or change Git branches.

printf '%s\n' 'HOSSAM-X READ-ONLY TERMUX INSPECTION'
printf '%s\n' 'No files or WhatsApp sessions will be modified.'
printf '\n%s\n' '--- Tool versions ---'
node --version 2>/dev/null || printf '%s\n' 'Node.js: unavailable'
npm --version 2>/dev/null || printf '%s\n' 'npm: unavailable'
git --version 2>/dev/null || printf '%s\n' 'Git: unavailable'

printf '\n%s\n' '--- Node.js processes ---'
found=0
for proc in /proc/[0-9]*; do
  [ -r "$proc/cmdline" ] || continue
  pid=${proc##*/}
  first_arg=$(tr '\0' '\n' < "$proc/cmdline" 2>/dev/null | sed -n '1p')
  case "$first_arg" in
    *node*) ;;
    *) continue ;;
  esac
  found=1
  exe=$(readlink "$proc/exe" 2>/dev/null || printf '%s' 'unavailable')
  cwd=$(readlink "$proc/cwd" 2>/dev/null || printf '%s' 'unavailable')
  entry=$(tr '\0' '\n' < "$proc/cmdline" 2>/dev/null | awk 'NR > 1 && $0 ~ /\.(js|cjs|mjs)$/ {print; exit}')
  [ -n "$entry" ] || entry='unknown'
  entry=${entry##*/}
  exe=${exe##*/}
  printf 'PID=%s NODE=%s ENTRY=%s CWD=%s\n' "$pid" "$exe" "$entry" "$cwd"
done
[ "$found" -eq 1 ] || printf '%s\n' 'No readable Node.js process found (Android may restrict /proc visibility).'

inspect_repo() {
  label=$1
  dir=$2
  printf '\n%s\n' "--- $label ---"
  if [ ! -d "$dir" ]; then
    printf 'directory=missing (%s)\n' "$dir"
    return
  fi
  printf 'directory=present (%s)\n' "$dir"
  if git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    branch=$(git -C "$dir" branch --show-current 2>/dev/null || printf '%s' 'unknown')
    commit=$(git -C "$dir" rev-parse --short HEAD 2>/dev/null || printf '%s' 'unknown')
    if git -C "$dir" diff --quiet && git -C "$dir" diff --cached --quiet; then
      tracked='clean'
    else
      tracked='modified'
    fi
    printf 'git_branch=%s git_head=%s tracked_files=%s\n' "$branch" "$commit" "$tracked"
  else
    printf '%s\n' 'git_repository=not detected'
  fi
}

inspect_repo 'E1 test workspace' "$HOME/hossam_x_e1_test"
inspect_repo 'Factory workspace' "$HOME/hossam_x_factory_workspace"

printf '\n%s\n' '--- Known session-directory presence only (contents are never read) ---'
for dir in \
  "$HOME/hossam_x_e1_test/runtime/e1-auth" \
  "$HOME/hossam_x_e1_test/runtime/e1-auth-clean-test" \
  "$HOME/hossam_x_factory_workspace/runtime-data/whatsapp-sessions/E1"; do
  if [ -d "$dir" ]; then
    printf 'present: %s\n' "${dir#"$HOME"/}"
  else
    printf 'absent: %s\n' "${dir#"$HOME"/}"
  fi
done

printf '\n%s\n' 'Inspection complete. No credentials, .env values, or session contents were accessed.'
