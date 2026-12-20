#!/bin/bash
set -eo pipefail

CONFIG_DIR="$HOME/.blackdogbot"
CONFIG_FILE="$CONFIG_DIR/config.yaml"
COMPOSE_FILE="$CONFIG_DIR/docker-compose.yaml"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
NC='\033[0m'

SEARXNG_PORT=18731
SCRAPLING_PORT=18733

print_header() {
    echo -e "${BLUE}╔════════════════════════════════════════════════════════════╗${NC}"
    echo -e "${BLUE}║           BlackDogBot Installation Script                  ║${NC}"
    echo -e "${BLUE}╚════════════════════════════════════════════════════════════╝${NC}"
    echo ""
}

print_success() {
    echo -e "${GREEN}✓${NC} $1"
}

print_warning() {
    echo -e "${YELLOW}!${NC} $1"
}

print_error() {
    echo -e "${RED}✗${NC} $1"
}

print_info() {
    echo -e "${CYAN}→${NC} $1"
}

prompt_input() {
    local prompt="$1"
    local default="$2"
    local var_name="$3"
    
    if [ -n "$default" ]; then
        echo -ne "${BLUE}?${NC} ${prompt} [${default}]: "
    else
        echo -ne "${BLUE}?${NC} ${prompt}: "
    fi
    
    read -r input
    
    if [ -z "$input" ] && [ -n "$default" ]; then
        printf -v "$var_name" "%s" "$default"
    else
        printf -v "$var_name" "%s" "$input"
    fi
}

prompt_required() {
    local prompt="$1"
    local var_name="$2"
    
    while true; do
        echo -ne "${BLUE}?${NC} ${prompt}: "
        read -r input
        if [ -n "$input" ]; then
            printf -v "$var_name" "%s" "$input"
            break
        fi
        print_error "This field is required"
    done
}

prompt_yesno() {
    local prompt="$1"
    local default="$2"
    
    if [ "$default" = "y" ]; then
        echo -ne "${BLUE}?${NC} ${prompt} [Y/n]: "
    else
        echo -ne "${BLUE}?${NC} ${prompt} [y/N]: "
    fi
    
    read -r answer
    
    if [ -z "$answer" ]; then
        answer="$default"
    fi
    
    [[ "$answer" =~ ^[Yy]$ ]]
}

check_dependencies() {
    echo -e "${YELLOW}Checking dependencies...${NC}"
    
    if ! command -v node &> /dev/null; then
        print_error "Node.js is not installed. Please install Node.js 22.13.0 or newer first."
        exit 1
    fi
    
    if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)'; then
        print_error "Node.js 22.13.0 or newer is required. Current version: $(node -v)"
        exit 1
    fi
    print_success "Node.js $(node -v)"

    if ! command -v python3 >/dev/null 2>&1 || ! python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)'; then
        print_error "Python 3.9 or newer is required for guarded updates and atomic data backups. Install it before continuing."
        exit 1
    fi

    local required_pnpm
    required_pnpm="$(node -e 'const pkg = require(process.argv[1]); if (!/^pnpm@[0-9]+\.[0-9]+\.[0-9]+$/.test(pkg.packageManager ?? "")) process.exit(1); console.log(pkg.packageManager.slice(5))' "$(get_script_dir)/package.json")" || {
        print_error "package.json must declare an exact pnpm version."
        exit 1
    }
    local installed_pnpm=""
    if command -v pnpm >/dev/null 2>&1; then
        installed_pnpm="$(pnpm --version 2>/dev/null || true)"
    fi
    if [ "$installed_pnpm" != "$required_pnpm" ]; then
        print_info "Installing the declared pnpm version: $required_pnpm"
        npm install --global --prefix "$HOME/.local" "pnpm@$required_pnpm"
        export PATH="$HOME/.local/bin:$PATH"
        hash -r
        if [ "$(pnpm --version 2>/dev/null || true)" != "$required_pnpm" ]; then
            print_error "The declared pnpm version is not available on PATH."
            exit 1
        fi
    fi
    print_success "pnpm $required_pnpm"

    if ! command -v dot &> /dev/null; then
        print_warning "Graphviz (dot) not found. Graph rendering will not work."
        print_warning "Install with: sudo pacman -S graphviz (Arch) or sudo apt install graphviz (Debian/Ubuntu)"
    else
        print_success "Graphviz $(dot -V 2>&1 | cut -d' ' -f5)"
    fi
    
    if command -v docker &> /dev/null && docker info >/dev/null 2>&1 && (docker compose version >/dev/null 2>&1 || command -v docker-compose >/dev/null 2>&1); then
        print_success "Docker $(docker --version | cut -d' ' -f3 | tr -d ',')"
        HAS_DOCKER=true
    else
        print_warning "Docker/Compose missing or inaccessible to current user; optional services unavailable."
        HAS_DOCKER=false
    fi
    
    echo ""
}

get_script_dir() {
    cd "$(dirname "$0")" && pwd
}

verify_native_sqlite() {
    node --input-type=module -e 'import Database from "better-sqlite3"; const db = new Database(":memory:"); db.prepare("SELECT 1").get(); db.close();' >/dev/null 2>&1
}

install_dependencies() {
    echo -e "${YELLOW}Installing dependencies...${NC}"
    
    SCRIPT_DIR=$(get_script_dir)
    cd "$SCRIPT_DIR"
    
    pnpm install --frozen-lockfile
    print_success "Dependencies installed"
    
    # Loading and querying detects wrong-ABI or unusable native bindings too.
    if ! verify_native_sqlite; then
        print_warning "SQLite native addon is unusable. Rebuilding..."
        if ! pnpm rebuild better-sqlite3 || ! verify_native_sqlite; then
            print_error "SQLite native addon is still unusable. Check the Node version and build tools (C++, make, Python 3), then retry."
            exit 1
        fi
    fi
    print_success "SQLite native addon verified"

    echo ""
}

setup_docker_services() {
    if [ "$HAS_DOCKER" = false ]; then
        print_warning "Skipping Docker services setup (Docker not installed)"
        START_SERVICES=false
        SETUP_SEARXNG=false
        SETUP_SCRAPLING=false
        echo "Docker unavailable. You can still configure remote search/scraping services."
        prompt_input "Existing SearXNG URL (optional)" "" SEARXNG_URL
        prompt_input "Existing Scrapling MCP URL (optional)" "" SCRAPLING_URL
        if [ -n "$SCRAPLING_URL" ]; then
            prompt_input "Scrapling API token (optional)" "" SCRAPLING_MCP_AUTH_TOKEN
        fi
        return
    fi
    
    echo -e "${YELLOW}Docker Services Setup${NC}"
    echo "BlackDogBot can use SearXNG (web search) and Scrapling (web scraping) as Docker containers."
    echo ""
    
    if prompt_yesno "Set up SearXNG for web search?" "y"; then
        SETUP_SEARXNG=true
        SEARXNG_URL="http://localhost:$SEARXNG_PORT"
        print_info "SearXNG will be available at $SEARXNG_URL"
    else
        SETUP_SEARXNG=false
        prompt_input "SearXNG URL (if you have your own instance)" "" SEARXNG_URL
    fi
    
    if prompt_yesno "Set up Scrapling (JS and stealth browser) for web scraping?" "y"; then
        SETUP_SCRAPLING=true
        SCRAPLING_URL="http://127.0.0.1:$SCRAPLING_PORT/mcp"
        print_info "Scrapling MCP will be available at $SCRAPLING_URL"
    else
        SETUP_SCRAPLING=false
        prompt_input "Scrapling MCP HTTP endpoint URL (e.g. https://host/mcp)" "" SCRAPLING_URL
        prompt_input "Scrapling API token (if required)" "" SCRAPLING_MCP_AUTH_TOKEN
    fi
    
    START_SERVICES=false
    if [ "$SETUP_SEARXNG" = true ] || [ "$SETUP_SCRAPLING" = true ]; then
        if prompt_yesno "Start services now?" "y"; then
            START_SERVICES=true
        fi
    fi
    
    echo ""
}

prepare_mcp_runtimes() {
    MCP_ROOT="${BLACKDOGBOT_MCP_ROOT:-$HOME/.local/share/blackdogbot/mcp}"
    if [ -n "$SEARXNG_URL" ]; then
        print_info "Installing pinned SearXNG MCP adapter..."
        SEARXNG_MCP_BIN="$(bash "$(get_script_dir)/scripts/install-mcp-runtime.sh" searxng | tail -n 1)"
    fi
    PLAYWRIGHT_MCP_BIN=""
    if prompt_yesno "Install Playwright MCP with a headless Firefox browser?" "y"; then
        print_info "Installing Playwright MCP and its matching Firefox..."
        PLAYWRIGHT_MCP_BIN="$(bash "$(get_script_dir)/scripts/install-mcp-runtime.sh" playwright | tail -n 1)"
    fi
}

create_docker_compose() {
    if [ "$SETUP_SEARXNG" = false ] && [ "$SETUP_SCRAPLING" = false ]; then
        return
    fi
    
    echo -e "${YELLOW}Creating Docker Compose configuration...${NC}"
    
    mkdir -p "$CONFIG_DIR"
    
    cat > "$COMPOSE_FILE" << 'EOF'
# BlackDogBot optional services
# Run with: docker compose -f ~/.blackdogbot/docker-compose.yaml up -d

services:
EOF

    if [ "$SETUP_SEARXNG" = true ]; then
        # Create SearXNG settings with JSON API enabled and bot detection disabled
        mkdir -p "$CONFIG_DIR/searxng"
        
        SEARXNG_SECRET=$(openssl rand -hex 32)
        
        cat > "$CONFIG_DIR/searxng/settings.yml" << SEARXNG_EOF
# SearXNG settings for BlackDogBot
# Bot detection disabled for local usage

use_default_settings: true

general:
  instance_name: "BlackDogBot Search"

search:
  safe_search: 0
  autocomplete: ""
  default_lang: "all"
  formats:
    - html
    - json

server:
  port: 8080
  bind_address: "0.0.0.0"
  secret_key: "${SEARXNG_SECRET}"
  limiter: false
  image_proxy: true
  http_protocol_version: "1.1"
  method: "GET"

botdetection:
  ip_enabled: false
  ip_lists:
    pass_ip:
      - 127.0.0.0/8
      - ::1/128
      - 172.16.0.0/12
      - 192.168.0.0/16
    block_ip: []
  link_token: false

outgoing:
  request_timeout: 10.0
  max_request_timeout: 15.0
  pool_connections: 100
  pool_maxsize: 20

engines:
  - name: google
    engine: google
    shortcut: g
    disabled: false
  - name: duckduckgo
    engine: duckduckgo
    shortcut: ddg
    disabled: false
  - name: bing
    engine: bing
    shortcut: bing
    disabled: false
SEARXNG_EOF
        
        cat >> "$COMPOSE_FILE" << EOF
  searxng:
    image: searxng/searxng@sha256:c750ee1d859b26d3aeae51c07f6a48c3a0bfbaa9195d71a18b258862d88c4c3c
    container_name: blackdogbot-searxng
    ports:
      - "127.0.0.1:${SEARXNG_PORT}:8080"
    environment:
      - SEARXNG_BASE_URL=http://localhost:${SEARXNG_PORT}/
    volumes:
      - ./searxng/settings.yml:/etc/searxng/settings.yml:ro
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "wget", "-q", "--spider", "http://localhost:8080/healthz"]
      interval: 30s
      timeout: 10s
      retries: 3

EOF
    fi

    if [ "$SETUP_SCRAPLING" = true ]; then
        SCRAPLING_ENV_FILE="$CONFIG_DIR/scrapling.env"
        SCRAPLING_MCP_AUTH_TOKEN="$(grep '^SCRAPLING_MCP_AUTH_TOKEN=' "$SCRAPLING_ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
        if [ -z "$SCRAPLING_MCP_AUTH_TOKEN" ]; then
            SCRAPLING_MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
            (umask 077; printf 'SCRAPLING_MCP_AUTH_TOKEN=%s\n' "$SCRAPLING_MCP_AUTH_TOKEN" > "$SCRAPLING_ENV_FILE")
        fi
        chmod 600 "$SCRAPLING_ENV_FILE"
        cat >> "$COMPOSE_FILE" << EOF
  scrapling:
    image: pyd4vinci/scrapling@sha256:b4e92cde7e7e2d9f5940e90ee796cbf7340843a6de7213c0c409fe3d2aadfd87
    container_name: blackdogbot-scrapling
    ports:
      - "127.0.0.1:$SCRAPLING_PORT:8000"
    env_file:
      - ./scrapling.env
    command: ["mcp", "--http", "--host", "0.0.0.0", "--port", "8000"]
    shm_size: 1g
    mem_limit: 4g
    pids_limit: 768
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "python3", "-c", "import socket; s=socket.create_connection(('127.0.0.1',8000),3); s.close()"]
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 40s

EOF
    fi

    print_success "Created $COMPOSE_FILE"
    
    if [ "$SETUP_SEARXNG" = true ]; then
        print_success "Created $CONFIG_DIR/searxng/settings.yml with JSON API enabled"
    fi
}

compose() {
    if docker compose version >/dev/null 2>&1; then
        docker compose "$@"
    else
        docker-compose "$@"
    fi
}

start_docker_services() {
    if [ "$START_SERVICES" = false ]; then
        return
    fi
    
    echo ""
    echo -e "${YELLOW}Starting Docker services...${NC}"
    
    cd "$CONFIG_DIR"
    
    if [ "$SETUP_SEARXNG" = true ]; then
        print_info "Pulling SearXNG image..."
        compose -f "$COMPOSE_FILE" pull searxng || { print_error "SearXNG image download failed"; return 1; }
    fi
    
    if [ "$SETUP_SCRAPLING" = true ]; then
        print_info "Pulling Scrapling image..."
        compose -f "$COMPOSE_FILE" pull scrapling || { print_error "Scrapling image download failed"; return 1; }
    fi
    
    print_info "Starting services..."
    if compose -f "$COMPOSE_FILE" up -d; then
        print_success "Services started"
    else
        print_error "Failed to start services. Try manually: docker compose -f $COMPOSE_FILE up -d"
        return 1
    fi
    
    print_info "Waiting for services to be ready..."
    sleep 5
    
    if [ "$SETUP_SEARXNG" = true ]; then
        if curl -s "http://localhost:$SEARXNG_PORT" > /dev/null 2>&1; then
            print_success "SearXNG is responding"
        else
            print_warning "SearXNG not responding yet (may need more time to start)"
        fi
    fi
    
    if [ "$SETUP_SCRAPLING" = true ]; then
        if [ "$(docker inspect blackdogbot-scrapling --format '{{.State.Health.Status}}' 2>/dev/null)" = "healthy" ]; then
            print_success "Scrapling is responding"
        else
            print_warning "Scrapling not responding yet (may need more time to start)"
        fi
    fi
}

verify_mcp_servers() {
    local skip=""
    # The user may have selected "do not start" for Docker services.
    # Verify all other servers, but do not claim these stopped containers work.
    if [ "$START_SERVICES" = false ]; then
        if [ "$SETUP_SCRAPLING" = true ]; then
            skip="scrapling"
        fi
        if [ "$SETUP_SEARXNG" = true ]; then
            skip="${skip:+$skip,}searxng"
        fi
    fi
    if [ ! -f "$CONFIG_DIR/mcp-servers.json" ]; then
        print_info "No MCP servers selected; skipping MCP verification."
        return
    fi
    print_info "Checking MCP handshakes and discovered tools..."
    local attempt
    for attempt in 1 2 3; do
        if BLACKDOGBOT_MCP_VERIFY_SKIP="$skip" node "$(get_script_dir)/scripts/verify-mcp-install.mjs"; then
            return
        fi
        if [ "$attempt" -lt 3 ]; then
            print_warning "MCP endpoints not ready; retrying connection check..."
            sleep 5
        fi
    done
    print_error "MCP setup failed verification. Check server logs before completing setup."
    return 1
}

create_systemd_service() {
    SYSTEMD_INSTALLED=false
    if ! prompt_yesno "Install and start BlackDogBot as a non-root systemd user service?" "y"; then
        print_warning "User service not installed; start manually with pnpm start."
        return
    fi
    local repo_dir revision
    repo_dir="$(get_script_dir)"
    if ! git -C "$repo_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        print_error "Guarded service installation requires a Git checkout."
        return 1
    fi
    revision="$(git -C "$repo_dir" rev-parse HEAD)"
    bash "$repo_dir/scripts/install-user-service.sh"
    local guard_dir="$HOME/.local/lib/blackdogbot"
    install -D -m 700 "$repo_dir/scripts/guarded-release.py" "$guard_dir/guarded-release.py"
    install -D -m 700 "$repo_dir/scripts/guarded-container-update.py" "$guard_dir/guarded-container-update.py"
    print_info "Preparing tested, rollback-capable initial release..."
    python3 "$guard_dir/guarded-release.py" prepare --repo "$repo_dir" --revision "$revision"
    python3 "$guard_dir/guarded-release.py" bootstrap --repo "$repo_dir" --revision "$revision"
    SYSTEMD_INSTALLED=true
    print_success "Guarded non-root systemd user service started."
    print_info "systemctl --user status blackdogbot.service"
    print_info "For boot before login, optionally run: sudo loginctl enable-linger $(id -un)"
}

yaml_string() {
    printf '%s' "$1" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read(),ensure_ascii=False))'
}

create_config() {
    echo -e "${YELLOW}Configuration Setup${NC}"
    echo ""
    
    mkdir -p "$CONFIG_DIR"
    print_success "Created $CONFIG_DIR"
    
    if [ -f "$CONFIG_FILE" ]; then
        echo -e "${YELLOW}Existing config found at $CONFIG_FILE${NC}"
        echo -ne "${BLUE}?${NC} Overwrite existing config? [y/N]: "
        read -r overwrite
        if [[ ! "$overwrite" =~ ^[Yy]$ ]]; then
            print_warning "Keeping existing config"
            return
        fi
    fi
    
    echo ""
    echo -e "${BLUE}AI Provider Configuration${NC}"
    echo "1) OpenRouter (recommended)"
    echo "2) OpenAI-compatible (Ollama, vLLM, etc.)"
    echo "3) LM Studio (local)"
    echo ""
    prompt_input "Select AI provider" "1" provider_choice
    
    if [ "$provider_choice" = "1" ]; then
        AI_PROVIDER="openrouter"
        prompt_required "OpenRouter API key (sk-or-...)" OPENROUTER_KEY
        prompt_input "Model to use" "anthropic/claude-sonnet-4" OPENROUTER_MODEL
        prompt_input "Requests per minute (RPM)" "60" OPENROUTER_RPM
        prompt_input "Tokens per minute (TPM)" "100000" OPENROUTER_TPM
    elif [ "$provider_choice" = "2" ]; then
        AI_PROVIDER="openai-compatible"
        prompt_input "Base URL" "http://localhost:11434" OAI_BASE_URL
        prompt_input "API key (optional, press Enter to skip)" "" OAI_KEY
        prompt_input "Model name" "llama3" OAI_MODEL
        prompt_input "Requests per minute (RPM)" "120" OAI_RPM
        prompt_input "Tokens per minute (TPM)" "200000" OAI_TPM
    else
        AI_PROVIDER="lm-studio"
        prompt_input "LM Studio base URL" "http://localhost:1234" LMSTUDIO_BASE_URL
        prompt_input "Model name (from LM Studio)" "" LMSTUDIO_MODEL
        prompt_input "Requests per minute (RPM)" "120" LMSTUDIO_RPM
        prompt_input "Tokens per minute (TPM)" "200000" LMSTUDIO_TPM
    fi
    
    echo ""
    echo -e "${BLUE}Telegram Configuration (optional)${NC}"
    echo "Leave empty to skip Telegram integration"
    echo ""
    prompt_input "Telegram Bot Token" "" TELEGRAM_TOKEN
    
    echo ""
    echo -e "${BLUE}Discord Configuration (optional)${NC}"
    echo "Leave empty to skip Discord integration"
    echo ""
    prompt_input "Discord Bot Token" "" DISCORD_TOKEN

    echo ""
    echo -e "${BLUE}Scheduler Configuration${NC}"
    
    DETECTED_TZ=""
    if command -v timedatectl &> /dev/null; then
        DETECTED_TZ=$(timedatectl show --property=Timezone --value 2>/dev/null || echo "")
    fi
    if [ -z "$DETECTED_TZ" ] && [ -f /etc/timezone ]; then
        DETECTED_TZ=$(cat /etc/timezone 2>/dev/null || echo "")
    fi
    
    if prompt_yesno "Enable scheduler?" "y"; then
        SCHEDULER_ENABLED="true"
        if [ -n "$DETECTED_TZ" ]; then
            prompt_input "Scheduler timezone" "$DETECTED_TZ" SCHEDULER_TZ
        else
            prompt_input "Scheduler timezone (e.g., Europe/Prague)" "UTC" SCHEDULER_TZ
        fi
    else
        SCHEDULER_ENABLED="false"
        SCHEDULER_TZ="UTC"
    fi
    
    echo ""
    echo -e "${BLUE}Embedding Configuration${NC}"
    echo "Embeddings are used for knowledge search (RAG)."
    echo ""
    echo "1) Local (recommended - runs on your machine)"
    echo "2) OpenRouter (uses cloud API)"
    echo ""
    prompt_input "Embedding provider" "1" embedding_choice
    
    if [ "$embedding_choice" = "1" ]; then
        EMBEDDING_PROVIDER="local"
        EMBEDDING_MODEL_PATH="onnx-community/Qwen3-Embedding-0.6B-ONNX"
        echo ""
        echo "Device selection:"
        echo "1) auto (detect best available)"
        echo "2) cpu (force CPU)"
        echo "3) cuda (force NVIDIA GPU)"
        prompt_input "Embedding device" "1" device_choice
        case $device_choice in
            2) EMBEDDING_DEVICE="cpu" ;;
            3) EMBEDDING_DEVICE="cuda" ;;
            *) EMBEDDING_DEVICE="auto" ;;
        esac
        echo ""
        echo "Quantization (smaller = faster, slightly less accurate):"
        echo "1) q8 (recommended - good balance)"
        echo "2) fp16 (more accurate, larger)"
        echo "3) fp32 (full precision, largest)"
        prompt_input "Quantization type" "1" dtype_choice
        case $dtype_choice in
            2) EMBEDDING_DTYPE="fp16" ;;
            3) EMBEDDING_DTYPE="fp32" ;;
            *) EMBEDDING_DTYPE="q8" ;;
        esac
    else
        EMBEDDING_PROVIDER="openrouter"
        if [ "$AI_PROVIDER" = "openrouter" ] && [ -n "$OPENROUTER_KEY" ]; then
            EMBEDDING_OR_KEY="$OPENROUTER_KEY"
        else
            prompt_required "OpenRouter API key for embeddings" EMBEDDING_OR_KEY
        fi
        prompt_input "Embedding model" "nvidia/llama-nemotron-embed-vl-1b-v2:free" EMBEDDING_OR_MODEL
    fi
    
    echo ""
    echo -e "${BLUE}Logging${NC}"
    echo "1) debug  2) info  3) warn  4) error"
    prompt_input "Log level" "2" log_level_choice
    case $log_level_choice in
        1) LOG_LEVEL="debug" ;;
        3) LOG_LEVEL="warn" ;;
        4) LOG_LEVEL="error" ;;
        *) LOG_LEVEL="info" ;;
    esac
    
    cat > "$CONFIG_FILE" << EOF
ai:
  provider: ${AI_PROVIDER}
EOF

    if [ "$AI_PROVIDER" = "openrouter" ]; then
        cat >> "$CONFIG_FILE" << EOF
  openrouter:
    apiKey: $(yaml_string "$OPENROUTER_KEY")
    model: $(yaml_string "$OPENROUTER_MODEL")
    rateLimits:
      rpm: ${OPENROUTER_RPM}
      tpm: ${OPENROUTER_TPM}
EOF
    elif [ "$AI_PROVIDER" = "openai-compatible" ]; then
        cat >> "$CONFIG_FILE" << EOF
  openaiCompatible:
    baseUrl: $(yaml_string "$OAI_BASE_URL")
    apiKey: $(yaml_string "${OAI_KEY:-local}")
    model: $(yaml_string "$OAI_MODEL")
    rateLimits:
      rpm: ${OAI_RPM}
      tpm: ${OAI_TPM}
EOF
    else
        cat >> "$CONFIG_FILE" << EOF
  lmStudio:
    baseUrl: $(yaml_string "$LMSTUDIO_BASE_URL")
    model: $(yaml_string "$LMSTUDIO_MODEL")
    rateLimits:
      rpm: ${LMSTUDIO_RPM}
      tpm: ${LMSTUDIO_TPM}
EOF
    fi

    if [ -n "$TELEGRAM_TOKEN" ]; then
        cat >> "$CONFIG_FILE" << EOF

telegram:
  botToken: $(yaml_string "$TELEGRAM_TOKEN")
EOF
    fi

    if [ -n "$DISCORD_TOKEN" ]; then
        cat >> "$CONFIG_FILE" << EOF

discord:
  botToken: $(yaml_string "$DISCORD_TOKEN")
EOF
    fi

    cat >> "$CONFIG_FILE" << EOF

scheduler:
  enabled: ${SCHEDULER_ENABLED}
  timezone: ${SCHEDULER_TZ}

knowledge:
  embeddingProvider: ${EMBEDDING_PROVIDER}
EOF

    if [ "$EMBEDDING_PROVIDER" = "local" ]; then
        cat >> "$CONFIG_FILE" << EOF
  embeddingModelPath: ${EMBEDDING_MODEL_PATH}
  embeddingDtype: ${EMBEDDING_DTYPE}
  embeddingDevice: ${EMBEDDING_DEVICE}
EOF
    else
        cat >> "$CONFIG_FILE" << EOF
  embeddingOpenRouterApiKey: $(yaml_string "$EMBEDDING_OR_KEY")
  embeddingOpenRouterModel: $(yaml_string "$EMBEDDING_OR_MODEL")
EOF
    fi

    local lancedb_path_json
    lancedb_path_json="$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$CONFIG_DIR/knowledge/lancedb")"
    cat >> "$CONFIG_FILE" << EOF
  lancedbPath: ${lancedb_path_json}

skills:
  directories: []

logging:
  level: ${LOG_LEVEL}
EOF

    # Search and scraping are separate MCP servers. Do not embed HTTP clients
    # in the agent or include provider-specific search URLs in its config.
    if [ -n "$SEARXNG_URL" ]; then
        CONFIG_DIR="$CONFIG_DIR" SEARXNG_URL="$SEARXNG_URL" SEARXNG_MCP_BIN="$SEARXNG_MCP_BIN" node <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const file = path.join(process.env.CONFIG_DIR, "mcp-servers.json");
let config = { mcpServers: {} };
if (fs.existsSync(file)) config = JSON.parse(fs.readFileSync(file, "utf8"));
if (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
  throw new Error("Invalid mcp-servers.json: expected an mcpServers object");
}
if (!config.mcpServers.searxng) {
  config.mcpServers.searxng = {
    command: process.env.SEARXNG_MCP_BIN,
    args: [],
    env: { SEARXNG_URL: process.env.SEARXNG_URL },
    strictOutputSchema: false,
    allowedTools: ["searxng_web_search", "searxng_search_suggestions", "searxng_instance_info", "web_url_read"],
  };
}
fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
fs.chmodSync(file, 0o600);
NODE
    fi

    if [ -n "$SCRAPLING_URL" ]; then
        CONFIG_DIR="$CONFIG_DIR" SCRAPLING_URL="$SCRAPLING_URL" SCRAPLING_MCP_AUTH_TOKEN="${SCRAPLING_MCP_AUTH_TOKEN:-}" node <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const file = path.join(process.env.CONFIG_DIR, "mcp-servers.json");
let config = { mcpServers: {} };
if (fs.existsSync(file)) config = JSON.parse(fs.readFileSync(file, "utf8"));
if (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
  throw new Error("Invalid mcp-servers.json: expected an mcpServers object");
}
const previous = config.mcpServers.scrapling || {};
const headers = { ...(previous.headers || {}) };
if (process.env.SCRAPLING_MCP_AUTH_TOKEN) headers.Authorization = "Bearer " + process.env.SCRAPLING_MCP_AUTH_TOKEN;
const server = {
  ...previous,
  url: process.env.SCRAPLING_URL,
  transport: "http",
  strictOutputSchema: false,
  allowedTools: ["browser_open", "browser_fetch_once", "browser_fetch", "browser_extract",
                 "browser_actions", "browser_screenshot", "close_session", "list_sessions",
                 "browser_network_requests", "browser_network_request"],
};
if (Object.keys(headers).length) server.headers = headers;
config.mcpServers.scrapling = server;
fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
fs.chmodSync(file, 0o600);
NODE
    fi

    print_success "Created $CONFIG_FILE"
    chmod 600 "$CONFIG_FILE"
    print_success "Set restrictive permissions on config"
}

register_playwright_mcp() {
    if [ -z "$PLAYWRIGHT_MCP_BIN" ]; then
        return
    fi

    local artifacts
    artifacts="$CONFIG_DIR/playwright-artifacts"
    mkdir -p "$artifacts"
    CONFIG_DIR="$CONFIG_DIR" PLAYWRIGHT_MCP_BIN="$PLAYWRIGHT_MCP_BIN" PLAYWRIGHT_ARTIFACTS="$artifacts" PLAYWRIGHT_BROWSERS_PATH="$MCP_ROOT/playwright/browsers" node <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const file = path.join(process.env.CONFIG_DIR, "mcp-servers.json");
let config = { mcpServers: {} };
if (fs.existsSync(file)) config = JSON.parse(fs.readFileSync(file, "utf8"));
if (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
  throw new Error("Invalid mcp-servers.json: expected mcpServers object");
}
if (config.mcpServers.playwright) {
  throw new Error("Refusing to replace an existing Playwright MCP config");
}
config.mcpServers.playwright = {
  command: process.env.PLAYWRIGHT_MCP_BIN,
  env: { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH },
  args: ["--browser", "firefox", "--headless", "--isolated", "--caps", "vision",
         "--output-dir", process.env.PLAYWRIGHT_ARTIFACTS],
  strictOutputSchema: false,
  allowedTools: [
    "browser_navigate", "browser_navigate_back", "browser_snapshot",
    "browser_take_screenshot", "browser_click", "browser_type",
    "browser_press_key", "browser_fill_form", "browser_wait_for",
    "browser_tabs", "browser_resize", "browser_select_option",
    "browser_console_messages", "browser_network_requests", "browser_close",
  ],
};
fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
fs.chmodSync(file, 0o600);
NODE
    print_success "Playwright MCP and matching Firefox browser installed."
}

create_directories() {
    echo ""
    echo -e "${YELLOW}Creating directories...${NC}"
    
    mkdir -p "$CONFIG_DIR/skills"
    mkdir -p "$CONFIG_DIR/knowledge/lancedb"
    mkdir -p "$CONFIG_DIR/cron"
    mkdir -p "$CONFIG_DIR/logs"
    mkdir -p "$CONFIG_DIR/workspace"
    mkdir -p "$CONFIG_DIR/prompts/prompt-fragments"
    mkdir -p "$CONFIG_DIR/model-profiles"
    mkdir -p "$CONFIG_DIR/rss-state"
    mkdir -p "$CONFIG_DIR/databases"
    mkdir -p "$CONFIG_DIR/sessions"
    mkdir -p "$CONFIG_DIR/models"
    
    print_success "Created all required directories"
}

copy_default_prompts() {
    SCRIPT_DIR=$(get_script_dir)
    PROMPTS_SRC="$SCRIPT_DIR/src/defaults/prompts"
    PROMPTS_DEST="$CONFIG_DIR/prompts"
    
    if [ -d "$PROMPTS_SRC" ]; then
        echo ""
        echo -e "${YELLOW}Copying default prompts...${NC}"
        
        if [ ! -d "$PROMPTS_DEST" ] || [ -z "$(ls -A "$PROMPTS_DEST" 2>/dev/null | grep -v prompt-fragments)" ]; then
            cp -r "$PROMPTS_SRC"/* "$PROMPTS_DEST/" 2>/dev/null || true
            print_success "Copied default prompts to $PROMPTS_DEST"
        else
            print_warning "Prompts directory already populated, skipping"
        fi
    fi
}

print_summary() {
    echo ""
    echo -e "${GREEN}╔════════════════════════════════════════════════════════════╗${NC}"
    echo -e "${GREEN}║              Installation Complete!                        ║${NC}"
    echo -e "${GREEN}╚════════════════════════════════════════════════════════════╝${NC}"
    echo ""
    echo "Configuration: $CONFIG_FILE"
    
    if [ -f "$COMPOSE_FILE" ]; then
        echo "Docker Compose: $COMPOSE_FILE"
    fi
    
    echo ""
    echo -e "${YELLOW}Next steps:${NC}"
    echo "  1. Review your config: cat $CONFIG_FILE"
    
    if [ -f "$COMPOSE_FILE" ] && [ "$START_SERVICES" = false ]; then
        echo "  2. Start Docker services: docker compose -f $COMPOSE_FILE up -d"
        echo "  3. Start the daemon:       pnpm start"
        echo "  4. Watch mode (dev):       pnpm dev"
    else
        echo "  2. Start the daemon:       pnpm start"
        echo "  3. Watch mode (dev):       pnpm dev"
    fi
    
    echo ""
    echo -e "${YELLOW}First run will download the embedding model (~2.1 GB)${NC}"
    echo ""
    
    if [ -f "$COMPOSE_FILE" ]; then
        echo -e "${CYAN}Docker service management:${NC}"
        echo "  Start:   docker compose -f $COMPOSE_FILE up -d"
        echo "  Stop:    docker compose -f $COMPOSE_FILE down"
        echo "  Logs:    docker compose -f $COMPOSE_FILE logs -f"
        echo "  Status:  docker compose -f $COMPOSE_FILE ps"
        echo ""
    fi

    if [ "$SYSTEMD_INSTALLED" = true ]; then
        echo -e "${CYAN}Systemd service:${NC}"
        echo "  Service: blackdogbot.service (systemd user)"
        echo "  Status:  systemctl --user status blackdogbot.service"
        echo "  Logs:    journalctl --user -u blackdogbot.service -f"
        echo ""
    fi
}

preflight_fresh_install() {
    # This interactive wizard is NOT an updater. Re-running it used to
    # overwrite config.yaml, Docker Compose and secret files on the host.
    if [[ -e "$CONFIG_FILE" || -L "$CONFIG_FILE" || -e "$COMPOSE_FILE" || -L "$COMPOSE_FILE" || -e "$HOME/.betterclaw/config.yaml" || -e "${CONFIG_FILE%/*}/docker-compose.yml" ]]; then
        print_error "Existing BlackDogBot configuration detected. Refusing destructive reinstall."
        print_info "Use scripts/upgrade.py plan as described in docs/upgrade.md."
        print_info "For MCP/Docker changes use the mcp-management or container-maintenance skill."
        return 1
    fi
    umask 077
}

main() {
    print_header
    preflight_fresh_install
    check_dependencies
    install_dependencies
    setup_docker_services
    prepare_mcp_runtimes
    create_docker_compose
    create_config
    create_directories
    if prompt_yesno "Enable password-protected web chat on 127.0.0.1:7011 with full bot tools?" "n"; then
        python3 "$(get_script_dir)/scripts/web-chat.py" --data-dir "$CONFIG_DIR"
    fi
    register_playwright_mcp
    copy_default_prompts
    start_docker_services
    verify_mcp_servers
    create_systemd_service
    print_summary
}

main "$@"
