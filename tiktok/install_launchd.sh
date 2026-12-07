#!/bin/bash
# 틱톡 적재 launchd 설치 (261207 오너 결정 — 맥 직접 적재).
#
# launchd는 iCloud·git 작업트리가 아니라 **로컬 런타임 사본**에서 실행한다(브랜치 전환·iCloud 지연 다운로드 영향 차단).
# 이 스크립트가 tiktok_to_bigquery.py를 런타임으로 복사하고 새 plist 2개를 등록한다. 기존 plist는 건드리지 않는다.
#   kr.egnis.tiktok-daily     04:45·06:20 — 최근 7일 확정 재적재(marts 04:30·bq_daily_all 06:00 재생성 직후)
#   kr.egnis.tiktok-snapshot  30분 간격   — 오늘 누적(광고주 1회 호출)
# 토큰: 정본 iCloud _secrets/tiktok_access_token. launchd는 iCloud를 못 읽어(TCC) 로컬 사본을 쓴다 — 설치 때 원본으로 갱신. 값은 출력하지 않는다.
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
RT="$HOME/Library/Application Support/Egnis_RF/tiktok-loader"
LA="$HOME/Library/LaunchAgents"
mkdir -p "$RT/logs"
install -m 644 "$SRC/tiktok_to_bigquery.py" "$RT/tiktok_to_bigquery.py"
TOK="$HOME/Library/Mobile Documents/com~apple~CloudDocs/_secrets/tiktok_access_token"
[ -s "$TOK" ] || { echo "토큰 없음: iCloud _secrets/tiktok_access_token" >&2; exit 1; }
# launchd는 iCloud를 못 읽으므로(TCC) 대화형 설치 시점에 로컬 사본을 원본으로 갱신한다. 토큰 교체 후엔 이 스크립트를 다시 실행.
install -m 600 "$TOK" "$HOME/.config/egnis_rf/tiktok_access_token"

plist() {  # label, mode, schedule-xml
  cat > "$LA/$1.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$1</string>
  <key>ProgramArguments</key><array>
    <string>/usr/bin/python3</string><string>-I</string>
    <string>$RT/tiktok_to_bigquery.py</string><string>$2</string>
  </array>
  <key>WorkingDirectory</key><string>$RT</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  $3
  <key>StandardOutPath</key><string>$RT/logs/$2.log</string>
  <key>StandardErrorPath</key><string>$RT/logs/$2.log</string>
</dict></plist>
EOF
  launchctl bootout "gui/$(id -u)/$1" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$LA/$1.plist"
  echo "등록: $1"
}

plist kr.egnis.tiktok-daily daily '<key>StartCalendarInterval</key><array>
    <dict><key>Hour</key><integer>4</integer><key>Minute</key><integer>45</integer></dict>
    <dict><key>Hour</key><integer>6</integer><key>Minute</key><integer>20</integer></dict>
  </array>'
plist kr.egnis.tiktok-snapshot snapshot '<key>StartInterval</key><integer>1800</integer>'
echo "런타임: $RT"
