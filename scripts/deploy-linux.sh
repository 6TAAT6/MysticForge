#!/usr/bin/env bash
# 在已备好项目依赖的 Linux 目录运行 bash scripts/deploy-linux.sh 或 ./scripts/deploy-linux.sh。
# 需要 Node >= 24.2.0、npm、flock、curl。首次发布会启动常驻网关，后续仅切换应用槽位。
set -Eeuo pipefail
node -e 'const [maj, min] = process.versions.node.split(".").map(Number); if (maj < 24 || (maj === 24 && min < 2)) { console.error("需要 Node >= 24.2.0"); process.exit(1); }'
cd -- "$(dirname -- "$0")/.."
MYSTIC_DATA_DIR="$(realpath -m "${MYSTIC_DATA_DIR:-$PWD/data}")"
MYSTIC_UPSTREAM_FILE="$(realpath -m "${MYSTIC_UPSTREAM_FILE:-$MYSTIC_DATA_DIR/upstream.json}")"
export MYSTIC_DATA_DIR MYSTIC_UPSTREAM_FILE
export MYSTIC_ARCHIVED_ASSETS_DIR="${MYSTIC_ARCHIVED_ASSETS_DIR:-$MYSTIC_DATA_DIR/archived-assets}"
export MYSTIC_GATEWAY_PORT="${MYSTIC_GATEWAY_PORT:-18176}"
export MYSTIC_GATEWAY_HOST="${MYSTIC_GATEWAY_HOST:-127.0.0.1}"
port_a="${MYSTIC_PORT_A:-18177}"
port_b="${MYSTIC_PORT_B:-18178}"
run="$MYSTIC_DATA_DIR/run"
upstream="$MYSTIC_UPSTREAM_FILE"
probe_host="$MYSTIC_GATEWAY_HOST"
if [[ $probe_host == 0.0.0.0 ]]; then probe_host=127.0.0.1; fi
mkdir -p "$run" "$PWD/.releases" "$(dirname "$upstream")"
exec 9>"$run/deploy.lock"
flock -n 9 || { echo '已有发布在执行' >&2; exit 1; }

# 只有运行目录与进程命令行都匹配，才允许向已有进程发信号。
managed_pid() {
  local name=$1 entry=$2 pid release
  read -r pid < "$run/$name.pid" || return 1
  read -r release < "$run/$name.release" || return 1
  [[ $pid =~ ^[1-9][0-9]+$ && $release == "$PWD/.releases/"* ]] || return 1
  grep -Fzxq -- "$release/dist-server/server/$entry.js" "/proc/$pid/cmdline" || return 1
  printf '%s' "$pid"
}

health() {
  local host=$1 port=$2 expected=$3
  curl --noproxy '*' -fs --max-time 2 "http://$host:$port/api/health" |
    node -e '
      const data = require("node:fs").readFileSync(0, "utf8");
      if (!data) process.exit(1);
      const h = JSON.parse(data);
      if (!h.ok || h.draining || h.buildId !== process.argv[1]) process.exit(1);
    ' "$expected"
}

wait_ready() {
  local host=$1 port=$2 build=$3 pid=$4
  for ((i=0; i<40; i++)); do
    kill -0 "$pid" 2>/dev/null || return 1
    if health "$host" "$port" "$build" && kill -0 "$pid" 2>/dev/null; then return 0; fi
    sleep 0.25
  done
  return 1
}

old_slot='' old_pid='' old_build='' gateway_pid='' candidate_pid='' new_gateway=''
slot=A port=$port_a
if [[ -f $upstream ]]; then
  old_slot=$(node -p 'require(process.argv[1]).slot' "$upstream")
  old_build=$(node -p 'require(process.argv[1]).buildId' "$upstream")
  case "$old_slot" in
    A) slot=B; port=$port_b ;;
    B) slot=A; port=$port_a ;;
    *) echo '现有上游未指定有效槽位，保留现场' >&2; exit 1 ;;
  esac
  old_pid=$(managed_pid "$old_slot" index) || { echo '旧槽进程无法核实' >&2; exit 1; }
  gateway_pid=$(managed_pid gateway gateway) || { echo '网关进程无法核实' >&2; exit 1; }
  health "$probe_host" "$MYSTIC_GATEWAY_PORT" "$old_build" || { echo '当前网关探活失败' >&2; exit 1; }
  cp -- "$upstream" "$run/upstream.previous.json"
fi
if managed_pid "$slot" index >/dev/null 2>&1; then echo '待用槽仍在排空，请稍后重试' >&2; exit 1; fi

release=$(mktemp -d "$PWD/.releases/$slot.XXXXXXXX")
pending=$(mktemp "$upstream.XXXXXXXX")
switched=0
rollback() {
  local status=$?
  trap - EXIT
  if (( status == 0 )); then return; fi
  echo "发布失败，检查 $release 下的日志" >&2
  if (( switched )); then
    if [[ -n $old_slot ]]; then
      cp -- "$run/upstream.previous.json" "$pending"
      mv -f -- "$pending" "$upstream"
      kill -HUP "$gateway_pid" || true
      if ! wait_ready "$probe_host" "$MYSTIC_GATEWAY_PORT" "$old_build" "$gateway_pid"; then
        echo '已恢复旧配置，网关未通过复查。保留两槽供排查' >&2
        exit "$status"
      fi
      echo "已回滚到槽 $old_slot" >&2
    else
      if [[ -n $new_gateway ]]; then kill -TERM "$new_gateway" 2>/dev/null || true; fi
      rm -f -- "$upstream"
    fi
  fi
  if [[ -n $candidate_pid ]]; then kill -TERM "$candidate_pid" 2>/dev/null || true; fi
  rm -f -- "$pending"
  exit "$status"
}
trap rollback EXIT
trap 'exit 130' INT TERM

npm run build
cp -R dist dist-server package.json "$release/"
build=$(node -p 'require(process.argv[1]).buildId' "$release/dist/version.json")
[[ -n $build && $build != undefined && $build != "$old_build" ]] || { echo '请使用唯一构建标识' >&2; exit 1; }
if [[ -n $old_slot ]]; then
  read -r previous_release < "$run/$old_slot.release"
  node scripts/archive-web-assets.mjs "$previous_release/dist/assets" "$MYSTIC_ARCHIVED_ASSETS_DIR"
fi
node scripts/archive-web-assets.mjs "$release/dist/assets" "$MYSTIC_ARCHIVED_ASSETS_DIR"

MYSTIC_HOST=127.0.0.1 MYSTIC_PORT="$port" MYSTIC_WEB_DIST_DIR="$release/dist" \
  nohup node "$release/dist-server/server/index.js" 9>&- </dev/null >"$release/app.log" 2>&1 &
candidate_pid=$!
printf '%s\n' "$candidate_pid" > "$run/$slot.pid"
printf '%s\n' "$release" > "$run/$slot.release"
wait_ready 127.0.0.1 "$port" "$build" "$candidate_pid" || { echo '新槽探活失败' >&2; exit 1; }
node -e '
  const {version, buildId} = require(process.argv[1]);
  console.log(JSON.stringify({host:"127.0.0.1", port:Number(process.argv[2]), slot:process.argv[3], version, buildId}));
' "$release/dist/version.json" "$port" "$slot" > "$pending"

switched=1
mv -f -- "$pending" "$upstream"
if [[ -n $gateway_pid ]]; then
  kill -HUP "$gateway_pid"
else
  nohup node "$release/dist-server/server/gateway.js" 9>&- </dev/null >"$release/gateway.log" 2>&1 &
  new_gateway=$!
  gateway_pid=$new_gateway
  printf '%s\n' "$gateway_pid" > "$run/gateway.pid"
  printf '%s\n' "$release" > "$run/gateway.release"
fi
wait_ready "$probe_host" "$MYSTIC_GATEWAY_PORT" "$build" "$gateway_pid" || { echo '网关未切换到新构建' >&2; exit 1; }
# 回滚窗口到此结束。网关已确认新构建，旧槽关闭监听并等待在途请求完成。
trap - EXIT INT TERM
if [[ -n $old_pid ]]; then
  if [[ $(managed_pid "$old_slot" index) == "$old_pid" ]]; then
    kill -TERM "$old_pid" || echo '旧槽未收到排空信号，请核实进程' >&2
  else
    echo '旧槽进程已变化，请核实排空状态' >&2
  fi
fi
echo "槽 $slot 已生效，构建 $build"
