---
title: "Set up TypeRelay MCP"
description: "Set up TypeRelay MCP with OAuth or personal access tokens, discovery metadata, exact API and MCP resources, and supported client configurations."
---

# Setup

Configure the exact Streamable HTTP resource URL and use OAuth sign-in or a personal access token. Hosted MCP access requires an active Pro trial, Pro or Team account. Self-hosted installations are unrestricted.

Use the endpoint for the region where your TypeRelay account is hosted.

| Region | MCP endpoint | Authorization server |
| --- | --- | --- |
| US | `https://mcp.typerelay.com/mcp` | `https://app.typerelay.com` |
| EU | `https://mcp.typerelay.eu/mcp` | `https://app.typerelay.eu` |

For an existing EU connection, update the client URL to `https://mcp.typerelay.eu/mcp`. If your client uses the dedicated OpenAI endpoint, use `https://mcp.typerelay.eu/mcp/app`. Reconnect and sign in again for OAuth because grants are bound to the exact resource URL.

For development, the MCP endpoint and protected-resource metadata are:

```text
http://localhost:3041/mcp
http://localhost:3041/.well-known/oauth-protected-resource/mcp
```

Production requires HTTPS. The protected-resource document advertises the TypeRelay application origin as its authorization server. That origin exposes:

```text
https://app.example.com/.well-known/oauth-authorization-server
https://app.example.com/integrations/register
https://app.example.com/integrations/authorize
https://app.example.com/integrations/token
```

Use the exact MCP endpoint, including `/mcp`, as the OAuth `resource` value. Compatible clients can register dynamically. Owners and admins can also pre-register public or `client_secret_post` clients under **Settings → Apps Access → OAuth**. Every OAuth client uses Authorization Code with S256 PKCE. MCP OAuth connections need at least `content:read`; requested scopes determine the available tools.

The dedicated OpenAI endpoint is `/mcp/app`, with protected-resource metadata at `/.well-known/oauth-protected-resource/mcp/app`. Use the full endpoint URL as the exact OAuth resource. It accepts only OAuth tokens for that resource; reconnect when switching from `/mcp`. Its fixed-action tool catalog is described in [Tools](./tools). The legacy `/mcp` catalog and credentials remain supported.

For clients without OAuth on `/mcp`, create a personal token under **Settings → Apps Access → Access Tokens** and supply it privately as `Authorization: Token <token>`. The permanent, full-scope secret is shown once. Account permissions still restrict every tool call.

Revoke a personal token or authorized app from **Settings → Apps Access**. Revocation stops new MCP calls immediately. Deleting a pre-registered client revokes all of its account grants. See [API authentication](../api/authentication) for scopes, token lifetimes and the API discovery endpoint.
