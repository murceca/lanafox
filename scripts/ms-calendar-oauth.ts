import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { TableClient } from "@azure/data-tables";
import { DefaultAzureCredential } from "@azure/identity";
import { ConfidentialClientApplication } from "@azure/msal-node";
import { EncryptedTableTokenStore } from "../apps/api/src/chat/calendar/graph-provider";

const REDIRECT_PORT = 3847;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/callback`;
const SCOPES = [
  "https://graph.microsoft.com/Calendars.ReadWrite",
  "offline_access",
];

async function main() {
  const clientId = process.env.MS_CLIENT_ID;
  const clientSecret = process.env.MS_CLIENT_SECRET;
  const authority =
    process.env.MS_AUTHORITY || "https://login.microsoftonline.com/consumers";
  const tableEndpoint = process.env.TABLE_ENDPOINT;
  const tableName = process.env.API_STATE_TABLE || "ApiState";
  const encryptionKey = process.env.CHAT_TOKEN_ENCRYPTION_KEY;

  if (!clientId || !clientSecret || !tableEndpoint || !encryptionKey) {
    console.error(
      "Missing required environment variables: MS_CLIENT_ID, MS_CLIENT_SECRET, TABLE_ENDPOINT, CHAT_TOKEN_ENCRYPTION_KEY",
    );
    process.exit(1);
  }

  const tableClient = new TableClient(
    tableEndpoint,
    tableName,
    new DefaultAzureCredential(),
  );
  const tokenStore = new EncryptedTableTokenStore(tableClient, encryptionKey);

  const cca = new ConfidentialClientApplication({
    auth: { clientId, clientSecret, authority },
    cache: { cachePlugin: tokenStore.createMsalCachePlugin() },
  });

  const expectedState = randomBytes(16).toString("hex");
  const authUrl = await cca.getAuthCodeUrl({
    scopes: SCOPES,
    redirectUri: REDIRECT_URI,
    state: expectedState,
    prompt: "consent",
  });

  console.log("Open the following URL in your browser to authorize Microsoft Calendar:");
  console.log(authUrl);
  console.log(`Waiting for OAuth callback on ${REDIRECT_URI} ...`);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", REDIRECT_URI);
      if (url.pathname !== "/callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }

      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const err = url.searchParams.get("error");

      if (err || !code || state !== expectedState) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("OAuth authorization failed or state mismatch.");
        server.close();
        process.exit(1);
      }

      const result = await cca.acquireTokenByCode({
        code,
        scopes: SCOPES,
        redirectUri: REDIRECT_URI,
      });

      if (!result?.accessToken) {
        throw new Error("Token exchange did not return an access token");
      }

      await tokenStore.save(cca.getTokenCache().serialize(), Date.now());
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(
        "Microsoft Calendar authorization succeeded! Encrypted token saved to Azure Table Storage. You may close this tab.",
      );
      console.log(
        "OAuth token cache encrypted and saved to Azure Table Storage (no tokens printed).",
      );
      server.close();
    } catch (error) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Failed to complete OAuth token exchange.");
      console.error(
        error instanceof Error ? error.message : "OAuth callback failed",
      );
      server.close();
      process.exit(1);
    }
  });

  server.listen(REDIRECT_PORT, "127.0.0.1");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Bootstrap failed");
  process.exit(1);
});
