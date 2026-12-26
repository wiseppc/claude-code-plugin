# Changelog

## 0.3.7 - 2026-12-25

- Updated the descriptions of both plugins and their marketplace entries. Tools, skills and the `wiseppc-live` server are unchanged.

## 0.3.6 - 2026-12-23

- `wiseppc-live` events: Walmart events now arrive for the Walmart (US) accounts your connection can read: performance alerts, items unpublished or out of stock, Buy Box changes and order cancellations. Up to 20 Walmart accounts are followed, in addition to the 20 Amazon marketplaces. A newly connected Walmart seller gets only the urgent performance alert for now, and return events do not arrive. Claude can read other Walmart events with `get_events`. `wiseppc_live_status` shows the Walmart accounts too.

## 0.3.5 - 2026-12-23

- Fixed: `wiseppc-live` could not sign in, or stay signed in, after a change on the WisePPC server; it failed with "The protected resource in WisePPC metadata does not match the server". The standard `wiseppc` plugin was not affected.
- Analytics skill: `query` takes no required date range (the last 30 days by default), offers hourly data where a dataset has it, and returns at most 190 days of daily data per request. The skill now also shows how to sort.
- `wiseppc-live` sign-in: signing in recovers by itself when WisePPC no longer knows the plugin's registration, signing out says so when it fails and also works when the stored sign-in is damaged, and a sign-in is only ever used with the server that issued it.
- `wiseppc-live` tools: several requests on an expired session recover together, the full tool list is read when it comes in pages, and offline the saved list appears after about 3 seconds. A new profile gets WisePPC's instructions in its first session.
- `wiseppc-live` events: the first checks are spread out so that a start does not hit the rate limit, an account that keeps failing no longer slows down the others, and the first notice about a change is left out when it only repeats what `submit_mutation` answered.
- `wiseppc-live` shutdown: a running token refresh and the saved lists are finished before the server stops.

## 0.3.4 - 2026-12-22

- Walmart (US): the README, plugin descriptions and skills now cover Walmart alongside Amazon Ads, Seller Central and eBay. Claude can analyze Walmart items and listing quality, item performance, inventory, orders, returns, cancellations, seller performance, search insights and pricing incentives. Walmart advertising, WFS inbound shipments and shipping labels are not included.
- Walmart changes: Claude can submit changes to Walmart items, prices, inventory, lag times, orders and returns through WisePPC, gated by default like every other change.
- Getting started: a connected Walmart account is enough on its own, like Amazon Ads, Seller Central or eBay.
- Corrections: deleting a seller listing and publishing a Brand Store page are gated by default, and an owner or admin can set them to direct or off (0.3.3 said always gated). Amazon Top Search Terms can be read before any account is connected. The analytics skill now says when customers' personal data starts on: when a business owner or admin signs in. An owner or admin can change it in WisePPC.

## 0.3.3 - 2026-12-17

- eBay: the README, plugin descriptions and skills now cover eBay alongside Amazon Ads and Seller Central. Claude can analyze eBay Promoted Listings, listings, traffic, orders, finances and buyer messages, and submit Promoted Listings, listing and buyer message reply changes through WisePPC.
- Getting started: a WisePPC account (the free 30-day trial includes MCP) with at least one Amazon Ads, Seller Central or eBay account connected. Amazon Ads is no longer described as required.
- Changes: publishing a Brand Store page is now available and always gated (it sends the store's whole draft to Amazon's review). A+ content changes, AWD orders, Sponsored Brands creatives and the other current operations are described, many operations take a dry run (`request.preview: true`), and the README links WisePPC's full list of changes. Deleting a seller listing is always gated.
- Tracking: `get_mutations` waits on `mutationIds` with `waitSeconds`. After a reviewer asks for changes, comment on the original change with the new one's ID.

## 0.3.2 - 2026-11-22

- The skills and README now describe WisePPC's current write rules. Changes on what a connection reads are gated by default (a person approves each one), and an owner or admin can set an operation to direct or off. Rule creation, creative assets, Multi-Channel Fulfillment cancels and revisions follow the connection's permission; archiving (deleting) Ads campaigns, ad groups, ads and targets is always gated.
- A sign-in connection can now use the WisePPC REST API: `issue_rest_token` gives a short-lived token with the connection's own permissions, for whole records, large results and full listing replacements. Listing patches and deletes queue through `submit_mutation`.

## 0.3.1 - 2026-11-14

- The analytics skill now names `run_sql` for raw SQL, WisePPC's new name for `run_query`. The old name keeps working until 2027-01-31.

## 0.3.0 - 2026-11-12

Two plugins now ship in one marketplace: `wiseppc` (standard) and the opt-in `wiseppc-live`.

### wiseppc

- Sign in with your WisePPC account (OAuth) instead of an API key. Run `/mcp`, pick `wiseppc` and authenticate: the browser opens WisePPC, you sign in, choose the business and approve. The API key field is gone; if you used an earlier version, sign in once through `/mcp`.
- A new connection is read-only: Claude never changes your Amazon account by itself. It proposes changes through WisePPC for a person to approve there. Owners and admins decide in WisePPC which changes a connection may propose and whether any may run without approval; permission changes apply on the next call.
- Fuller skills for analytics, connecting and submitting changes, with clearer triggers for Amazon Ads, Seller Central, Brand Store and Attribution questions.
- Skills use WisePPC's current tool names.
- Directory listing details: display name, icon, documentation, support, privacy policy and terms links. Documentation points to wiseppc.com/docs/mcp and the homepage to wiseppc.com/mcp (both plugins).
- The WisePPC settings page for connections is now **AI Integration → Connections & Permissions** (it was AI Connections & MCP Keys).
- The experimental event bridge from earlier previews is removed from this plugin. Events are now available through `wiseppc-live`.

### wiseppc-live (new, opt-in)

- Install it instead of `wiseppc`, never both. It signs in by itself (browser, loopback sign-in) and gives you the same WisePPC tools.
- It pushes WisePPC events into your Claude Code session as a channel: approvals, rejections, completions, failures and comments for changes made in that session, plus listing and catalog changes for the Amazon seller accounts the connection can read.
- No separate event permission is needed.
- Requires Node.js 20 or later.
- Channels are a Claude Code research preview. Start Claude Code with `claude --dangerously-load-development-channels plugin:wiseppc-live@<marketplace>`, or ask an organization admin to allow the plugin through `allowedChannelPlugins`. The tools work without channels.

## 0.1.2 - 2026-10-07

- The plugin manifest now declares the MIT license too (0.1.1 changed the LICENSE file but left the manifest saying `UNLICENSED`).

## 0.1.1 - 2026-10-07

- The plugin is now released under the MIT license: you may use, copy, modify and redistribute it without restriction.

## 0.1.0 - 2026-10-07

First public release of the WisePPC plugin for Claude Code.

- Connects Claude Code to the WisePPC MCP server at https://mcp.wiseppc.com/mcp for Amazon Ads and seller analytics.
- Authenticates with a WisePPC API key created in the WisePPC webapp, entered in Claude's secure plugin configuration field.
- Three skills: connect (check access and the available tools), analytics (structured dataset discovery and queries), and mutations (submit changes, track their status, and fix and revise a failed change).
- Changes follow your API key's grants: each granted write is either approved by a person in WisePPC or sent directly.
