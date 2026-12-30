---
name: x-research
description: Read public X (Twitter) posts, account timelines and lists without signing in. Use for X links, social news leads, and scheduled X monitoring.
userInvocable: true
disableModelInvocation: false
---

# Read public X content

Use only the tools already available. This workflow needs no X account, API key or shell access. Use public records and stop on access restrictions. Do not send private URLs, cookies, credentials or other private data to a third-party reader.

## Public lists

For a public X list URL of the form `https://x.com/i/lists/LIST_ID`, try its public RSS feed at `https://nitter.mizuki.st/i/lists/LIST_ID/rss`. Replace LIST_ID with the digits from the supplied URL. This third-party endpoint returned 99 entries from a real list on 2026-12-30. It can fail or become stale. If blocked, stop using that route rather than trying to circumvent a challenge.

When available, call `fetch_rss` with that URL, `maxItems: 150`, and `mode: "latest"`. Do not use "unseen" for change alerts: it marks the feed items seen before their relevance or delivery is decided. Check the returned title, link, item count, dates and feed age. The full items array may be stored in a variable. Use `run_code` or `inspect_variable` to read it, including entries outside the preview. Examine `pubDate`, `dc_creator`, `contentMarkdown` and `link`. The ID is the numeric segment after /status/. For a mirror link to an actual public post, construct its original X link with the observed handle and ID (for example `https://x.com/HANDLE/status/POST_ID`), and read the original embed for significant candidates. Identify the mirror as the source if the embed fails.

For a large RSS batch, use the actual saved items array name from fetch_rss. For example, this extracts the review fields without HTML and reports the time coverage:

```js
const posts = fetch_rss_1.map(item => ({
  id: String(item.link ?? "").match(/\/status\/(\d+)/)?.[1],
  link: item.link, date: item.pubDate, author: item.dc_creator,
  text: item.contentMarkdown ?? item.description ?? ""
}));
const times = posts.map(p => Date.parse(p.date)).filter(Number.isFinite);
print({ count: posts.length, oldest: times.length ? new Date(Math.min(...times)).toISOString() : null,
  newest: times.length ? new Date(Math.max(...times)).toISOString() : null });
return posts;
```

Read the saved returned posts in batches, compare dates and IDs with the last completed boundary, and inspect significant candidates. A restricted preview alone is not a complete scan.

If the feed is unavailable, inspect the list URL or public embed at `https://publish.x.com/oembed?url=ENCODED_LIST_URL&omit_script=1`. The latter may return just its title and widget link. A login page or empty widget does not mean there are no new posts. The official list feed and membership APIs require authorization. FxEmbed has no documented list feed.

If the user provides the list's member handles, or a public source really shows them, check the individual account timelines above. Preserve the observed membership source and distinguish partial membership from a complete roster. Do not treat the list owner or an unrelated account as a member without evidence. If the list cannot be read, use any topic search or known-account fallback allowed by the task, record the missing list coverage, and ask for an exported member roster if exact coverage matters.

## Individual posts

1. Open a direct public `https://x.com/HANDLE/status/POST_ID` or `https://twitter.com/HANDLE/status/POST_ID` with `mcp.searxng.web_url_read` when available. It tries X's official oEmbed service first. Verify the returned author, date, ID and post text. A linked video, image, thread or reply has not been read unless the tool actually returned its content.
2. If the embed is unavailable or lacks detail, the public FxEmbed JSON API can return the post at `https://api.fxtwitter.com/2/status/POST_ID`. Read it with the available web reader. Check that `code` is 200 and `status.id` matches the requested ID. Use `status.text`, `status.author.screen_name`, `status.created_at` and `status.url`. Cite the original post URL and identify FxEmbed as the third-party source. It may be outdated, fail, or omit parts of the post.
3. If neither source yields the post, use an indexed result only as a clearly labeled lead. An unavailable or deleted post cannot be reconstructed from a headline.

## Recent posts from a known public account

Read `https://api.fxtwitter.com/2/profile/HANDLE/statuses?count=5`. Replace HANDLE with the observed or supplied handle, without the @. Use a larger page count when useful. The API can return more or fewer posts than requested. It may fail for some accounts.

Use `web_url_read` with `maxLength: 180000` for JSON so the whole response can fit in a saved variable. The visible preview is only a prefix. Inspect the saved data. When `run_code` is available, this example extracts the fields needed for monitoring without repeating the full JSON in the conversation. Replace the example variable name with the exact current stub name.

```js
const value = mcp_searxng_web_url_read_1;
const data = typeof value === "string"
  ? JSON.parse(value.trim().replace(/^```json\s*/i, "").replace(/\s*```$/, ""))
  : value;
if (data.code !== 200 || !Array.isArray(data.results)) {
  print("Timeline unavailable or incomplete");
  return;
}
const posts = data.results.map(p => ({
  id: p.id, url: p.url, author: p.author?.screen_name,
  date: p.created_at, text: p.text,
  repostedBy: p.reposted_by?.screen_name
}));
const nextCursor = data.cursor?.bottom ?? null;
print({ count: posts.length, nextCursor });
print(posts);
return { posts, nextCursor };
```

The code result saves the posts array. Use the exact cursor printed before the posts, because variable metadata may shorten long strings. If the response is cut off, use a smaller page or fetch a complete response before parsing. If there are more relevant posts, pass the exact `cursor.bottom` as the URL-encoded `cursor` query parameter to get the next page. Stop at the requested time boundary. Check timestamps rather than assuming order, and distinguish reposts from newly authored posts. The direct URLs and IDs are the stable identifiers. Do not retry a failing or rate-limited endpoint repeatedly.

If FxEmbed is unavailable, search indexed X posts for the account and relevant terms, for example `site:x.com/NASA/status`. Also try `site:twitter.com/NASA/status`. Read individual links. Indexed results may omit recent posts. Do not present partial coverage as the account's complete timeline.

## Monitoring

Search using relevant terms and language, for example `site:x.com inurl:status`. Use search date constraints when available. Open the specific posts and compare publication time and meaning against the saved history. An X post establishes what an account said. Verify significant claims independently where possible. Label snippet-only reports, mirrors and unresolved sources.

For recurring jobs, compare post IDs and event changes with the private checkpoint and delivered reports. For a finite feed, check that its oldest returned timestamp reaches the previous completed boundary. If the feed is stale, truncated or misses that boundary, record the gap. Preserve the last complete boundary for each source. Do not repeat routine access failures in each change notification. Follow the saved delivery policy.

References: [X embeds](https://help.x.com/en/using-x/embed-x-feed), [FxEmbed API](https://docs.fxembed.com/api/introduction/), [X Lists API](https://docs.x.com/x-api/lists).
