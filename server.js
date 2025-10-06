// server.js
import express from "express";
import session from "express-session";
import fetch from "node-fetch";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import { Buffer } from "buffer";
import { GoogleGenAI } from "@google/genai";

dotenv.config();

const ai = new GoogleGenAI({ apiKey: process.env.GOOGLE_GEMINI_API_KEY });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use(express.static(path.join(__dirname, "public")));

// Add this:
app.use(express.json()); // Parse JSON bodies
app.use(express.urlencoded({ extended: true }));

app.use(
  session({
    secret: process.env.SESSION_SECRET || "change_this_in_production",
    resave: false,
    saveUninitialized: false,
    // NOTE: For production, use a real session store (Redis, DB) and secure cookies.
  })
);

const CLIENT_ID = process.env.GITHUB_CLIENT_ID;
const CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;

// Home page
app.get("/", (req, res) => {
  res.render("index", { user: req.session.user });
});

// Step 1: Redirect user to GitHub for authorization
app.get("/login", (req, res) => {
  // simple state for CSRF protection (store in session)
  const state = Math.random().toString(36).substring(2);
  req.session.oauth_state = state;

  // Scope:
  // - "repo" => read/write access to private repos (use if you need private repos)
  // - "public_repo" => only public repo access
  // - for read-only private repo listing you'd still need "repo"
  const scope = "repo"; // change to "public_repo" if you only want public repos

  const authorizeUrl = `https://github.com/login/oauth/authorize?client_id=${CLIENT_ID}&scope=${encodeURIComponent(
    scope
  )}&state=${state}`;
  res.redirect(authorizeUrl);
});

// Step 2: GitHub redirects back with code. Exchange for an access token.
app.get("/callback", async (req, res) => {
  const { code, state } = req.query;
  if (!code) return res.status(400).send("No code received from GitHub");
  if (!state || state !== req.session.oauth_state) {
    return res.status(400).send("Invalid state (possible CSRF)");
  }

  try {
    const tokenResp = await fetch(
      "https://github.com/login/oauth/access_token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          code,
        }),
      }
    );

    const tokenJson = await tokenResp.json();
    if (tokenJson.error) {
      console.error("Token error:", tokenJson);
      return res.status(500).send("Failed to obtain access token");
    }

    const accessToken = tokenJson.access_token;
    req.session.access_token = accessToken;

    // Fetch basic user profile
    const userResp = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `token ${accessToken}`,
        "User-Agent": "github-oauth-app",
      },
    });
    const userJson = await userResp.json();
    req.session.user = userJson;

    res.redirect("/repos");
  } catch (err) {
    console.error(err);
    res.status(500).send("Server error during OAuth callback");
  }
});

// Step 3: Fetch the user's repositories and render page
app.get("/repos", async (req, res) => {
  const token = req.session.access_token;
  if (!token) return res.redirect("/");

  try {
    // fetch up to 100 repos (pagination for many repos)
    const reposResp = await fetch(
      "https://api.github.com/user/repos?per_page=100",
      {
        headers: {
          Authorization: `token ${token}`,
          "User-Agent": "github-oauth-app",
        },
      }
    );

    if (!reposResp.ok) {
      const text = await reposResp.text();
      return res.status(reposResp.status).send(`GitHub API error: ${text}`);
    }

    const repos = await reposResp.json();
    res.render("repos", { user: req.session.user, repos });
  } catch (err) {
    console.error(err);
    res.status(500).send("Server error fetching repos");
  }
});

// View files in a specific repo (root folder)
app.get("/repos/:owner/:repo/files", async (req, res) => {
  const token = req.session.access_token;
  if (!token) return res.redirect("/");

  const { owner, repo } = req.params;
  const pathParam = req.query.path || ""; // allow folder navigation

  try {
    const url = `https://api.github.com/repos/${owner}/${repo}/contents/${pathParam}`;
    const response = await fetch(url, {
      headers: {
        Authorization: `token ${token}`,
        "User-Agent": "github-oauth-app",
      },
    });

    if (!response.ok) {
      const text = await response.text();
      return res.status(response.status).send(`GitHub API error: ${text}`);
    }

    const contents = await response.json();
    res.render("files", { owner, repo, path: pathParam, contents });
  } catch (err) {
    console.error(err);
    res.status(500).send("Error fetching repository contents");
  }
});

// Show file content
app.get("/repos/:owner/:repo/file/view", async (req, res) => {
  const token = req.session.access_token;
  if (!token) return res.redirect("/");

  const { owner, repo } = req.params;
  const pathParam = req.query.path;
  if (!pathParam) return res.status(400).send("File path is required");

  try {
    const url = `https://api.github.com/repos/${owner}/${repo}/contents/${pathParam}`;
    const response = await fetch(url, {
      headers: {
        Authorization: `token ${token}`,
        "User-Agent": "github-oauth-app",
      },
    });

    if (!response.ok) {
      const text = await response.text();
      return res.status(response.status).send(`GitHub API error: ${text}`);
    }

    const fileData = await response.json();
    if (fileData.type !== "file") return res.status(400).send("Not a file");

    const content = Buffer.from(fileData.content, "base64").toString("utf-8");

    res.render("file-view", { owner, repo, path: pathParam, content });
  } catch (err) {
    console.error(err);
    res.status(500).send("Error fetching file content");
  }
});

// Helper function: retry logic for overloaded models
async function generateWithRetry(
  prompt,
  models = ["gemini-2.5-pro", "gemini-2.5-flash"],
  retries = 3,
  delay = 2000
) {
  for (const model of models) {
    for (let i = 0; i < retries; i++) {
      try {
        const completion = await ai.models.generateContent({
          model: model,
          contents: prompt,
        });
        return (
          completion.text ||
          completion.choices?.[0]?.message?.content ||
          "No content generated."
        );
      } catch (err) {
        if (err.status === 503 && i < retries - 1) {
          console.log(`Model ${model} overloaded, retrying in ${delay}ms...`);
          await new Promise((r) => setTimeout(r, delay));
        } else if (err.status === 503) {
          console.log(
            `Model ${model} still overloaded. Trying next model if available.`
          );
          break; // move to next model in the list
        } else {
          throw err; // throw other errors
        }
      }
    }
  }
  throw new Error(
    "All models are currently overloaded. Please try again later."
  );
}

app.get("/repos/:owner/:repo/generate-readme-async", async (req, res) => {
  const token = req.session.access_token;
  if (!token) return res.status(401).send("Unauthorized");

  const { owner, repo } = req.params;

  try {
    // Step 1: Get default branch
    const repoResp = await fetch(
      `https://api.github.com/repos/${owner}/${repo}`,
      {
        headers: { Authorization: `token ${token}` },
      }
    );
    const repoData = await repoResp.json();
    const branch = repoData.default_branch || "main";

    // Step 2: Fetch all files recursively using Git Trees API
    const treeResp = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/git/trees/${branch}?recursive=1`,
      {
        headers: { Authorization: `token ${token}` },
      }
    );
    const treeData = await treeResp.json();

    if (!treeData.tree) {
      return res.status(404).send("No files found in the repository.");
    }

    // Step 3: Filter blobs (files) and create summary
    const files = treeData.tree.filter((f) => f.type === "blob");
    const summary = files.map((f) => f.path).join("\n");

    // Step 4: Build prompt for README generation
    const prompt = `
Generate a professional README.md for the GitHub repository "${repo}" with these files:
${summary}
Include sections: Description, Installation, Usage, Contributing, License.
`;

    // Step 5: Generate README with retry logic
    const readme = await generateWithRetry(prompt);

    res.send(`<pre>${readme}</pre>`);
  } catch (err) {
    console.error(err);
    res.status(500).send("Error generating README: " + err.message);
  }
});

app.get("/repos/:owner/:repo/edit-readme", async (req, res) => {
  const token = req.session.access_token;
  if (!token) return res.redirect("/");

  const { owner, repo } = req.params;

  try {
    let readmeContent = "";
    let sha = null;

    const resp = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/README.md`,
      {
        headers: {
          Authorization: `token ${token}`,
          Accept: "application/vnd.github.v3+json",
        },
      }
    );

    if (resp.status === 200) {
      const data = await resp.json();
      readmeContent = Buffer.from(data.content, "base64").toString("utf-8");
      sha = data.sha;
    }

    res.render("edit-readme", { owner, repo, readmeContent, sha });
  } catch (err) {
    console.error(err);
    res.status(500).send("Error fetching README: " + err.message);
  }
});

app.post("/repos/:owner/:repo/save-readme", async (req, res) => {
  const token = req.session.access_token;
  if (!token) return res.status(401).send("Unauthorized");

  const { owner, repo } = req.params;
  const { content, sha } = req.body;

  try {
    const response = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/README.md`,
      {
        method: "PUT",
        headers: {
          Authorization: `token ${token}`,
          Accept: "application/vnd.github.v3+json",
        },
        body: JSON.stringify({
          message: sha ? "Update README.md" : "Create README.md",
          content,
          sha: sha || undefined,
          branch: "main",
        }),
      }
    );

    if (response.ok) {
      res.send("README.md saved successfully!");
    } else {
      const err = await response.json();
      res.status(response.status).send(JSON.stringify(err));
    }
  } catch (err) {
    console.error(err);
    res.status(500).send("Error saving README: " + err.message);
  }
});

// Logout
app.get("/logout", (req, res) => {
  req.session.destroy(() => {
    res.redirect("/");
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
