# Shared plumbing for the forum scripts. Sourced, never executed.
#
# Expects the sourcing script to have set ROOT to the repo root, defined `die`,
# and set `-euo pipefail`.
#
# The forum is Exercism's own, at <base>/forum. The scripts use its JSON API
# under <base>/api/v2/forum as the `exercism-agent` user, who is a moderator.
# Every request, reads included, sends that user's token as a Bearer token. The
# base is config.json `forum.base`, and FORUM_BASE (in the environment or in
# .env) overrides it, for example to point the scripts at a local server.
#
# Every thread about translating one language is in the Translation category
# (config.json `forum.category_id`), and its `locale` says which language it is
# for. The functions marked LOCALE are the only places that read or send
# `locale`.

# forum_init
#
# Loads .env, and sets FORUM_BASE, FORUM_API and FORUM_AUTH. A FORUM_BASE or
# EXERCISM_API_TOKEN already in the environment wins over the one in .env,
# so a run pointed at a local server never sends the production token.
forum_init() {
  command -v curl >/dev/null || die "curl is required"
  command -v jq >/dev/null || die "jq is required"

  local env_base="${FORUM_BASE-}" env_token="${EXERCISM_API_TOKEN-}"
  local has_base="${FORUM_BASE+x}" has_token="${EXERCISM_API_TOKEN+x}"
  if [ -f "$ROOT/.env" ]; then
    set -a
    # shellcheck disable=SC1091
    . "$ROOT/.env"
    set +a
  fi
  [ -z "$has_base" ] || FORUM_BASE="$env_base"
  [ -z "$has_token" ] || EXERCISM_API_TOKEN="$env_token"
  [ -n "${EXERCISM_API_TOKEN:-}" ] ||
    die "EXERCISM_API_TOKEN is not set (check .env; see .env.example)"

  FORUM_BASE="${FORUM_BASE:-$(jq -r .forum.base "$ROOT/config.json")}"
  FORUM_API="$FORUM_BASE/api/v2/forum"
  FORUM_AUTH=(-H "Authorization: Bearer ${EXERCISM_API_TOKEN}")
  # The website may turn away a script's default user agent, so .env can name one.
  [ -z "${EXERCISM_API_USER_AGENT:-}" ] || FORUM_AUTH+=(-A "$EXERCISM_API_USER_AGENT")
}

# The Translation category's key, which the API takes as `category_id`.
forum_category_id() { jq -r .forum.category_id "$ROOT/config.json"; }

# The same category as a path (`support/translation`), which search takes.
forum_category_path() { jq -r .forum.category_path "$ROOT/config.json"; }

# forum_thread_url <slug> <thread-id> [<post-number>]
forum_thread_url() {
  printf '%s/forum/t/%s/%s%s\n' "$FORUM_BASE" "$1" "$2" "${3:+/$3}"
}

# forum_request <what-we-were-doing> <method> <path> [<json-body>]
#
# Calls <FORUM_API><path> in the current shell and sets FORUM_STATUS and
# FORUM_BODY. It stops the script only when no answer came back.
forum_request() {
  local what="$1" method="$2" path="$3" data="${4:-}" resp
  local args=(-sS -m 30 -X "$method" "${FORUM_AUTH[@]}" -H "Accept: application/json" -w $'\n%{http_code}')
  if [ -n "$data" ]; then
    args+=(-H "Content-Type: application/json" --data-binary "$data")
  fi

  resp="$(curl "${args[@]}" "$FORUM_API$path")" ||
    die "$what: the request to $FORUM_API$path failed (timeout or network error). If it was a write, read the thread to see whether it landed before trying again."

  FORUM_STATUS="${resp##*$'\n'}"
  FORUM_BODY="${resp%$'\n'*}"
  [ "$resp" != "$FORUM_STATUS" ] || FORUM_BODY=""
}

# The `error.type` of the last answer, or nothing.
forum_error_type() { printf '%s' "$FORUM_BODY" | jq -r '.error.type? // empty' 2>/dev/null || true; }

# forum_ok: whether the last answer was a 2xx with a JSON body.
forum_ok() { [[ "$FORUM_STATUS" == 2* ]] && printf '%s' "$FORUM_BODY" | jq -e . >/dev/null 2>&1; }

# forum_fail <what-we-were-doing>
#
# Stops the script with the status and the API's error from the last answer.
# A validation failure is a 400 with `error.errors`, and a refused action has
# `error.type` and `error.message`. A rate limit is a bare 429, and a proxy or
# Cloudflare error arrives as HTML. A refusal wrote nothing, but a timeout on a
# write may have written, which is why a failed write is never retried without
# reading the thread first.
forum_fail() {
  local what="$1" code="$FORUM_STATUS" body="$FORUM_BODY"
  if [ "$code" = "429" ]; then
    die "$what: the forum rate-limited the request (HTTP 429). Wait a minute, then check whether it landed before trying again."
  fi
  if [ "$(forum_error_type)" = "forum_invalid_locale" ]; then
    die "$what: the forum refused the language (HTTP $code, forum_invalid_locale). The forum takes threads only for languages the website serves, and this language isn't served yet. Start its threads once the website serves it."
  fi
  if printf '%s' "$body" | jq -e '.error' >/dev/null 2>&1; then
    die "$what: the forum refused the request (HTTP $code): $(printf '%s' "$body" | jq -c '.error')"
  fi
  die "$what: the forum returned HTTP ${code:-(none)} with a body that is not the API's JSON. First 500 bytes:
$(printf '%s' "$body" | head -c 500)"
}

# forum_api <what-we-were-doing> <method> <path> [<json-body>]
#
# Echoes the response body when the answer is a 2xx. Otherwise it stops with
# forum_fail, so `body="$(forum_api ...)" || exit 1` at the call site stops the
# script (`die` has already written the message to stderr).
forum_api() {
  forum_request "$@"
  forum_ok || forum_fail "$1"
  printf '%s' "$FORUM_BODY"
}

# forum_thread_exists <thread-id>
#
# Succeeds if the thread is on the forum, and fails if the forum answers
# 404 `forum_thread_not_found`. Any other answer stops the script.
forum_thread_exists() {
  forum_request "reading thread $1" GET "/threads/$1?page=1&per_page=1"
  forum_ok && return 0
  [ "$FORUM_STATUS" = "404" ] && [ "$(forum_error_type)" = "forum_thread_not_found" ] && return 1
  forum_fail "reading thread $1"
}

# forum_require_glossary_thread <lang> <thread-id>
#
# Stops the script if the glossary thread tracked for <lang> isn't on the forum.
forum_require_glossary_thread() {
  forum_thread_exists "$2" ||
    die "the glossary thread tracked for $1 (languages/$1/tracking.json glossary.topic_id $2) isn't on the forum. Run ./scripts/create-forum-glossary-post $1 to start a new one and record its id."
}

# forum_reply <thread-id> <markdown>
#
# Posts a reply and prints `<post url> (post <id>)`.
forum_reply() {
  local thread_id="$1" markdown="$2" body
  body="$(forum_api "posting the reply" POST "/threads/${thread_id}/posts" \
    "$(jq -n --arg m "$markdown" '{content_markdown: $m}')")" || exit 1
  printf '%s (post %s)\n' \
    "$(forum_thread_url "$(jq -r .thread.slug <<<"$body")" "$thread_id" "$(jq -r .post.number <<<"$body")")" \
    "$(jq -r .post.id <<<"$body")"
}

# forum_read_thread <thread-id>
#
# Prints the whole thread as one JSON object, `{locale, thread, posts}`, with
# every post in post number order, reading as many pages as the thread has.
forum_read_thread() {
  local thread_id="$1" page=1 pages body thread posts='[]'
  while :; do
    body="$(forum_api "reading thread $thread_id" GET "/threads/${thread_id}?page=${page}&per_page=100")" || exit 1
    thread="$(jq -c .thread <<<"$body")"
    posts="$(jq -c --argjson more "$(jq -c .posts <<<"$body")" '. + $more' <<<"$posts")"
    pages="$(jq -r '.meta.total_pages // 1' <<<"$body")"
    [ "$page" -lt "$pages" ] || break
    page=$((page + 1))
  done
  jq -n --argjson thread "$thread" --argjson posts "$posts" \
    "{locale: (\$thread | $(forum_thread_locale_jq)), thread: \$thread, posts: \$posts}"
}

# LOCALE. The jq path to the language of a thread from thread show.
forum_thread_locale_jq() { printf '%s' '.locale'; }

# LOCALE. forum_create_thread <locale> <title> <markdown>
#
# Starts a thread in the Translation category for one language, and prints the
# API's `thread`.
forum_create_thread() {
  local locale="$1" title="$2" markdown="$3" body
  body="$(forum_api "creating the $locale thread" POST "/threads" \
    "$(jq -n --arg c "$(forum_category_id)" --arg l "$locale" --arg t "$title" --arg m "$markdown" \
      '{category_id: $c, locale: $l, title: $t, content_markdown: $m}')")" || exit 1
  jq -c .thread <<<"$body"
}

# LOCALE. forum_search_threads <locale> [<query>]
#
# Searches one language's threads in the Translation category, and prints one
# line of JSON for each thread found: `{id, slug, title}`. The category goes
# into `q` as well as `category`, because a search with no words and no
# filters in `q` finds nothing.
forum_search_threads() {
  local locale="$1" query="${2:-}" page=1 pages body params
  while :; do
    params="$(jq -rn --arg q "category:$(forum_category_path)${query:+ $query}" --arg c "$(forum_category_path)" \
      --arg l "$locale" --arg p "$page" \
      '{q: $q, category: $c, locale: $l, page: $p, per_page: "50"} | to_entries | map("\(.key)=\(.value | @uri)") | join("&")')"
    body="$(forum_api "searching the $locale threads" GET "/search?$params")" || exit 1
    jq -c '.results[].thread | {id, slug, title}' <<<"$body"
    pages="$(jq -r '.meta.total_pages // 1' <<<"$body")"
    [ "$page" -lt "$pages" ] || break
    page=$((page + 1))
  done
}
