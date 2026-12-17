import { isAdminSession } from "./setup.js";
import { getAppSession } from "../auth/routes.js";
import { hashPassword } from "../auth/session.js";
import {
  createLocalUser,
  deleteUser,
  getSetting,
  getUserById,
  getUserByUsername,
  listOidcGroupMappings,
  countOidcOnlyUsers,
  listUsers,
  listWhitelist,
  listFluxerWhitelist,
  removeFluxerWhitelistEntry,
  removeOidcGroupMapping,
  removeWhitelistEntry,
  replaceOidcGroupMappings,
  setOidcGroupMapping,
  setSetting,
  updateUser,
  upsertFluxerWhitelistEntry,
  upsertWhitelistEntry,
} from "../db/index.js";
import {
  getFluxerBotConfig,
  getVoiceBotConfig,
  mergeSecretField,
  normalizeFluxerPrefix,
  normalizeVoiceMessageCleanupSettings,
} from "../settings/runtime.js";
import {
  integrationsAdminPayload,
  saveIntegrationsSettings,
} from "../settings/integrations.js";
import {
  operationalSettingsAdminPayload,
  saveOperationalSettings,
} from "../settings/operational.js";
import {
  saveSecuritySettings,
  securitySettingsAdminPayload,
} from "../settings/security.js";
import { handleRegistrationAdminRoutes } from "../auth/registrationRoutes.js";
import { resolveEmailFromOidcProfile } from "../auth/oidcUser.js";
import { hasPasswordHash } from "../auth/hybridPassword.js";
import {
  legacyOidcIdentityStatus,
  reconcileOidcUsernameFromStoredProfile,
} from "../auth/legacyOidcIdentity.js";
import { validatePasswordPolicy } from "../auth/passwordPolicy.js";
import { revealTemporaryPassword, temporaryPasswordFields } from "../auth/temporaryPassword.js";
import { getRegistrationRequestById } from "../db/registrationRequests.js";
import { looksLikeLoginEmail, normalizeLoginEmail } from "../db/index.js";
import {
  checkForContainerUpdate,
  getContainerUpdateSettings,
  saveContainerUpdateSettings,
} from "./containerUpdates.js";
import { getBuildInfo } from "../radio/buildInfo.js";
import {
  createShareLink,
  enrichShareLink,
  listShareLinks,
  revokeShareLink,
  ADMIN_LISTENER_LINK_TTL,
  ADMIN_GUEST_BROADCASTER_TTL,
  resolveTtlForCreate,
} from "../db/shareLinks.js";
import { resolvePublicBaseUrl } from "./publicBaseUrl.js";
import {
  getBrandingSettings,
  readBrandingBody,
  resetBrandingSettings,
} from "../http/branding.js";
import { saveCustomVisualizer } from "../db/brandingAssets.js";
import { publicDisplayName, publicUserPresentation } from "../db/userProfile.js";
import { roleInfoForUser } from "../auth/permissions.js";
import { publishPresenceRoster, publishProfileChanged } from "./liveEvents.js";
import {
  listSitePresenceRoster,
  updateSitePresenceActorProfile,
} from "../presence/sitePresence.js";
import { refreshChatTypingForActor } from "../chat/chatTypingPublish.js";
import { getActiveListenerCount } from "../radio/streamHub.js";
import { verifyVoiceBotCredentials, credentialsFingerprint } from "../discord/verifyBot.js";
import { verifyFluxerBotCredentials } from "../fluxer/verifyBot.js";
import {
  getFluxerBotRuntimeStatus,
  getVoiceBotRuntimeStatus,
  maybeAutoStartManagedVoiceBot,
  startManagedVoiceBot,
  stopManagedVoiceBot,
} from "../voice/voiceBotManager.js";
import {
  writeAdminJsonError,
  writeAdminJsonFailure,
  voiceBotClientError,
} from "../security/clientErrors.js";

function voiceBotPayload() {
  const voiceBot = getVoiceBotConfig();
  const runtime = getVoiceBotRuntimeStatus();
  return {
    voiceBot: {
      clientId: voiceBot.clientId || "",
      botToken: voiceBot.botToken || "",
      botTokenConfigured: !!voiceBot.botToken,
      enabled: voiceBot.enabled !== false,
      publicBaseUrl: getSetting("publicBaseUrl", ""),
      messageCleanup: normalizeVoiceMessageCleanupSettings(voiceBot.messageCleanup),
      verified: voiceBot.verified
        ? {
            at: voiceBot.verified.at,
            botId: voiceBot.verified.botId,
            botUsername: voiceBot.verified.botUsername,
            applicationId: voiceBot.verified.applicationId,
            applicationName: voiceBot.verified.applicationName ?? null,
          }
        : null,
    },
    runtime,
    inviteUrl: voiceBot.clientId
      ? `https://discord.com/api/oauth2/authorize?client_id=${encodeURIComponent(voiceBot.clientId)}&permissions=36700160&scope=bot%20applications.commands`
      : null,
    note: runtime.mode === "external"
      ? "Voice bot runs as the collabfm-voice Docker service. Verify credentials here; restart that container to apply token changes."
      : "Save credentials, verify them, then use Start bot — or leave enabled and the backend will start it automatically after verify/startup.",
  };
}

function fluxerBotPayload() {
  const fluxerBot = getFluxerBotConfig();
  const runtime = getFluxerBotRuntimeStatus();
  return {
    fluxerBot: {
      botToken: fluxerBot.botToken,
      botTokenConfigured: !!fluxerBot.botToken,
      enabled: fluxerBot.enabled !== false,
      prefix: fluxerBot.prefix,
      instanceUrl: fluxerBot.instanceUrl || "",
      verified: fluxerBot.verified
        ? {
            at: fluxerBot.verified.at,
            botId: fluxerBot.verified.botId,
            botUsername: fluxerBot.verified.botUsername,
          }
        : null,
    },
    runtime,
    note:
      runtime.mode === "external"
        ? "The voice bot runs as the collabfm-voice Docker service. Verify the token here; restart that container to apply token changes."
        : "Save the token, verify it, then Start bot. Leave enabled and the backend also starts it at startup.",
    commands: [
      { name: `${fluxerBot.prefix}join`, description: "Join your voice channel on Main station" },
      { name: `${fluxerBot.prefix}station <name>`, description: "Switch station (no name lists stations)" },
      { name: `${fluxerBot.prefix}heart`, description: "Heart the current track (or react ❤️ on the now-playing card)" },
      { name: `${fluxerBot.prefix}leave`, description: "Leave the voice channel" },
      { name: `${fluxerBot.prefix}help`, description: "Show the command list" },
    ],
  };
}

function resolveVoiceBotCredentials(body = {}) {
  const current = getSetting("voiceBot", {});
  const clientId = body.clientId != null ? String(body.clientId).trim() : current.clientId;
  const botToken = mergeSecretField(body.botToken, current.botToken);
  return { clientId, botToken, current };
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid request"));
      }
    });
    req.on("error", () => reject(new Error("Invalid request")));
  });
}

function forbidden(res) {
  return writeAdminJsonError(res, 403, "Admin required");
}

function resolveAdminLoginEmail(user) {
  const stored = normalizeLoginEmail(user.login_email);
  if (stored) return stored;
  if (user.auth_source === "oidc") {
    const profileEmail = resolveEmailFromOidcProfile(user);
    if (profileEmail) return profileEmail;
    if (hasPasswordHash(user) && looksLikeLoginEmail(user.username)) {
      return normalizeLoginEmail(user.username);
    }
    return null;
  }
  if (user.registration_request_id) {
    const request = getRegistrationRequestById(user.registration_request_id);
    if (request?.email) return normalizeLoginEmail(request.email);
  }
  return null;
}

export async function handleAdminRoutes(req, res, pathname, method) {
  if (!pathname.startsWith("/api/admin")) return false;
  if (!isAdminSession(req)) return forbidden(res);

  if (pathname === "/api/admin/users" && method === "GET") {
    const { publicLevelInfo } = await import("../db/userLevel.js");
    return json(res, 200, {
      users: listUsers().map((u) => {
        const presentation = publicUserPresentation(u);
        const roleInfo = roleInfoForUser(u);
        return {
          ...u,
          block_guest_action_xp: !!u.block_guest_action_xp,
          has_password: !!(u.password_hash && String(u.password_hash).trim()),
          mustChangePassword: Number(u.must_change_password) === 1,
          hasTempPassword: !!u.temp_password_encrypted,
          totp_enabled: Number(u.totp_enabled) === 1,
          level: publicLevelInfo(u),
          nickname: String(u.display_name || "").trim() || null,
          displayName: presentation?.displayName ?? u.username,
          loginEmail: resolveAdminLoginEmail(u),
          oidcSubject: u.oidc_subject || null,
          legacyOidcIdentity: legacyOidcIdentityStatus(u),
          avatar: presentation?.avatar ?? null,
          bio: presentation?.bio ?? null,
          genres: presentation?.genres ?? [],
          roleColor: roleInfo.roleColor,
          last_login_ip: u.last_login_ip ?? null,
        };
      }),
    });
  }

  if (pathname === "/api/admin/users" && method === "POST") {
    try {
      const body = await readBody(req);
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const role = body.role || "listener";
      const requirePasswordChange = body.requirePasswordChange !== false;
      if (!username || !password) return writeAdminJsonError(res, 400, "Username and password required");
      if (!["admin", "broadcaster", "listener"].includes(role)) {
        return writeAdminJsonError(res, 400, "Invalid role");
      }
      const policy = validatePasswordPolicy(password);
      if (!policy.ok) return writeAdminJsonError(res, 400, policy.error);
      const temp = requirePasswordChange ? await temporaryPasswordFields(password) : null;
      if (temp?.error) return writeAdminJsonError(res, temp.status, temp.error);
      const user = createLocalUser({
        username,
        passwordHash: temp ? temp.fields.password_hash : await hashPassword(password),
        role,
        mustChangePassword: requirePasswordChange,
        tempPasswordEncrypted: temp ? temp.fields.temp_password_encrypted : null,
      });
      return json(res, 201, {
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
          auth_source: user.auth_source,
          mustChangePassword: Number(user.must_change_password) === 1,
          hasTempPassword: !!user.temp_password_encrypted,
        },
      });
    } catch (e) {
      console.error("[admin] create user failed:", e);
      if (String(e?.message || "").includes("UNIQUE")) {
        return writeAdminJsonError(res, 409, "Username taken");
      }
      return writeAdminJsonError(res, 400, "Invalid request");
    }
  }

  const tempPasswordMatch = pathname.match(/^\/api\/admin\/users\/(\d+)\/temp-password$/);
  if (tempPasswordMatch && method === "GET") {
    const id = Number(tempPasswordMatch[1]);
    const existing = getUserById(id);
    if (!existing) return writeAdminJsonError(res, 404, "Not found");
    if (Number(existing.must_change_password) !== 1 || !existing.temp_password_encrypted) {
      return writeAdminJsonError(res, 404, "No temporary password is stored for this user");
    }
    const password = revealTemporaryPassword(existing);
    if (!password) return writeAdminJsonError(res, 404, "Temporary password could not be revealed");
    return json(res, 200, { password });
  }

  const userMatch = pathname.match(/^\/api\/admin\/users\/(\d+)$/);
  if (userMatch) {
    const id = Number(userMatch[1]);
    if (method === "PATCH") {
      try {
        const body = await readBody(req);
        const session = getAppSession(req);
        const existing = getUserById(id);
        if (!existing) return writeAdminJsonError(res, 404, "Not found");

        if (
          session &&
          String(id) === session.user.id &&
          existing.role === "admin" &&
          body.role &&
          body.role !== "admin"
        ) {
          return writeAdminJsonError(res, 400, "You cannot remove your own admin role");
        }

        const fields = {};
        if (body.role && ["admin", "broadcaster", "listener"].includes(body.role)) {
          fields.role = body.role;
        }
        if (typeof body.enabled === "boolean") fields.enabled = body.enabled ? 1 : 0;
        if (body.username) fields.username = String(body.username).trim();
        if (body.password || body.regenerateTempPassword === true) {
          const { applyHybridOidcPassword, hasPasswordHash, oidcLocalPasswordAllowed } = await import(
            "../auth/hybridPassword.js"
          );
          const requirePasswordChange =
            body.regenerateTempPassword === true || body.requirePasswordChange === true;
          const temp = requirePasswordChange
            ? await temporaryPasswordFields(body.regenerateTempPassword === true ? undefined : String(body.password || ""))
            : null;
          if (temp?.error) return writeAdminJsonError(res, temp.status, temp.error);
          const password = temp ? temp.password : String(body.password || "");
          const policy = validatePasswordPolicy(password);
          if (!policy.ok) return writeAdminJsonError(res, 400, policy.error);

          if (existing.auth_source === "oidc") {
            if (!oidcLocalPasswordAllowed()) {
              return writeAdminJsonError(res, 400, "Cannot set password for OIDC users");
            }
            const isFirstPassword = !hasPasswordHash(existing);
            const hybridResult = await applyHybridOidcPassword(existing, password, {
              requireEmailOnFile: isFirstPassword,
            });
            if (hybridResult.error) {
              return writeAdminJsonError(res, hybridResult.status, hybridResult.error);
            }
            const user = requirePasswordChange
              ? updateUser(hybridResult.user.id, {
                  must_change_password: 1,
                  temp_password_encrypted: temp.fields.temp_password_encrypted,
                })
              : hybridResult.user;
            const { publicLevelInfo } = await import("../db/userLevel.js");
            const presentation = publicUserPresentation(user);
            const roleInfo = roleInfoForUser(user);
            updateSitePresenceActorProfile(String(user.id), {
              displayName: presentation.displayName || user.username,
              avatar: presentation.avatar,
              roleColor: roleInfo.roleColor,
              roleType: user.role,
              level: presentation.level?.level,
            });
            publishPresenceRoster(listSitePresenceRoster());
            publishProfileChanged({
              userId: String(user.id),
              isGuest: false,
              profile: {
                userId: String(user.id),
                username: user.username,
                displayName: presentation.displayName || user.username,
                avatarUrl: presentation.avatar,
                bio: presentation.bio,
                genres: presentation.genres,
                level: presentation.level,
                roleColor: roleInfo.roleColor,
                roleType: user.role,
                enabled: !!user.enabled,
              },
            });
            refreshChatTypingForActor(String(user.id), {
              displayName: presentation.displayName || user.username,
              avatar: presentation.avatar,
              roleType: user.role,
              isGuest: false,
            });
            return json(res, 200, {
              user: {
                id: user.id,
                username: user.username,
                role: user.role,
                auth_source: user.auth_source,
                enabled: !!user.enabled,
                has_password: true,
                mustChangePassword: Number(user.must_change_password) === 1,
                hasTempPassword: !!user.temp_password_encrypted,
                experience_points: user.experience_points ?? 0,
                block_guest_action_xp: !!user.block_guest_action_xp,
                level: publicLevelInfo(user),
              },
              loginEmailAssigned: hybridResult.loginEmailAssigned === true,
              loginEmail: hybridResult.loginEmail || null,
            });
          }

          if (existing.auth_source !== "local") {
            return writeAdminJsonError(res, 400, "Cannot set password for this account type");
          }
          fields.password_hash = await hashPassword(password);
          fields.must_change_password = requirePasswordChange ? 1 : 0;
          fields.temp_password_encrypted = requirePasswordChange
            ? temp.fields.temp_password_encrypted
            : null;
        }
        if (typeof body.blockGuestActionXp === "boolean") {
          fields.block_guest_action_xp = body.blockGuestActionXp ? 1 : 0;
        }
        const user = updateUser(id, fields);
        if (!user) return writeAdminJsonError(res, 404, "Not found");
        const { publicLevelInfo } = await import("../db/userLevel.js");
        const presentation = publicUserPresentation(user);
        const roleInfo = roleInfoForUser(user);
        updateSitePresenceActorProfile(String(user.id), {
          displayName: presentation.displayName || user.username,
          avatar: presentation.avatar,
          roleColor: roleInfo.roleColor,
          roleType: user.role,
          level: presentation.level?.level,
        });
        publishPresenceRoster(listSitePresenceRoster());
        publishProfileChanged({
          userId: String(user.id),
          isGuest: false,
          profile: {
            userId: String(user.id),
            username: user.username,
            displayName: presentation.displayName || user.username,
            avatarUrl: presentation.avatar,
            bio: presentation.bio,
            genres: presentation.genres,
            level: presentation.level,
            roleColor: roleInfo.roleColor,
            roleType: user.role,
            enabled: !!user.enabled,
          },
        });
        refreshChatTypingForActor(String(user.id), {
          displayName: presentation.displayName || user.username,
          avatar: presentation.avatar,
          roleType: user.role,
          isGuest: false,
        });
        return json(res, 200, {
          user: {
            id: user.id,
            username: user.username,
            role: user.role,
            enabled: !!user.enabled,
            auth_source: user.auth_source,
            has_password: !!(user.password_hash && String(user.password_hash).trim()),
            mustChangePassword: Number(user.must_change_password) === 1,
            hasTempPassword: !!user.temp_password_encrypted,
            experience_points: user.experience_points ?? 0,
            block_guest_action_xp: !!user.block_guest_action_xp,
            level: publicLevelInfo(user),
          },
        });
      } catch (e) {
        console.error("[admin] update user failed:", e);
        return writeAdminJsonError(res, 400, "Invalid request");
      }
    }
    if (method === "DELETE") {
      const session = getAppSession(req);
      if (String(id) === session?.user?.id) {
        return writeAdminJsonError(res, 400, "Cannot delete yourself");
      }
      const existing = getUserById(id);
      if (!existing) return writeAdminJsonError(res, 404, "Not found");
      if (existing.role === "admin") {
        const adminCount = listUsers().filter((u) => u.role === "admin").length;
        if (adminCount <= 1) {
          return writeAdminJsonError(res, 400, "Cannot delete the last admin account");
        }
      }
      deleteUser(id);
      return json(res, 200, { ok: true });
    }
  }

  const refreshOidcEmailMatch = pathname.match(
    /^\/api\/admin\/users\/(\d+)\/refresh-oidc-email$/,
  );
  if (refreshOidcEmailMatch && method === "POST") {
    const id = Number(refreshOidcEmailMatch[1]);
    const existing = getUserById(id);
    if (!existing) return writeAdminJsonError(res, 404, "Not found");
    const { normalizeOidcConfig } = await import("../auth/oidcUser.js");
    const { refreshOidcLoginEmail } = await import("../auth/oidcEmailRefresh.js");
    const oidc = normalizeOidcConfig(getSetting("oidc", { enabled: false }));
    const result = await refreshOidcLoginEmail(existing, oidc);
    if (result.error) {
      return json(res, result.status || 400, {
        error: result.error,
        needsSsoVerification: result.needsSsoVerification === true,
        needsIdpAdminToken: result.needsIdpAdminToken === true,
      });
    }
    const user = result.user;
    const { publicLevelInfo } = await import("../db/userLevel.js");
    const presentation = publicUserPresentation(user);
    const roleInfo = roleInfoForUser(user);
    return json(res, 200, {
      ok: true,
      refreshed: result.refreshed === true,
      email: result.email,
      source: result.source,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        auth_source: user.auth_source,
        enabled: !!user.enabled,
        has_password: !!(user.password_hash && String(user.password_hash).trim()),
        totp_enabled: Number(user.totp_enabled) === 1,
        level: publicLevelInfo(user),
        nickname: String(user.display_name || "").trim() || null,
        displayName: presentation?.displayName ?? user.username,
        loginEmail: resolveAdminLoginEmail(user),
        oidcSubject: user.oidc_subject || null,
        legacyOidcIdentity: legacyOidcIdentityStatus(user),
        avatar: presentation?.avatar ?? null,
        roleColor: roleInfo.roleColor,
      },
    });
  }

  const reconcileOidcMatch = pathname.match(
    /^\/api\/admin\/users\/(\d+)\/reconcile-oidc-username$/,
  );
  if (reconcileOidcMatch && method === "POST") {
    const id = Number(reconcileOidcMatch[1]);
    const existing = getUserById(id);
    if (!existing) return writeAdminJsonError(res, 404, "Not found");
    const result = reconcileOidcUsernameFromStoredProfile(existing);
    if (result.error) {
      return json(res, result.status || 400, {
        error: result.error,
        needsSsoVerification: result.needsSsoVerification === true,
      });
    }
    const user = result.user;
    const { publicLevelInfo } = await import("../db/userLevel.js");
    const presentation = publicUserPresentation(user);
    const roleInfo = roleInfoForUser(user);
    return json(res, 200, {
      ok: true,
      reconciled: result.reconciled === true,
      providerSub: result.providerSub,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        auth_source: user.auth_source,
        enabled: !!user.enabled,
        has_password: !!(user.password_hash && String(user.password_hash).trim()),
        totp_enabled: Number(user.totp_enabled) === 1,
        experience_points: user.experience_points ?? 0,
        block_guest_action_xp: !!user.block_guest_action_xp,
        level: publicLevelInfo(user),
        nickname: String(user.display_name || "").trim() || null,
        displayName: presentation?.displayName ?? user.username,
        loginEmail: resolveAdminLoginEmail(user),
        oidcSubject: user.oidc_subject || null,
        legacyOidcIdentity: legacyOidcIdentityStatus(user),
        avatar: presentation?.avatar ?? null,
        bio: presentation?.bio ?? null,
        genres: presentation?.genres ?? [],
        roleColor: roleInfo.roleColor,
        last_login_ip: user.last_login_ip ?? null,
      },
    });
  }

  const resetTotpMatch = pathname.match(/^\/api\/admin\/users\/(\d+)\/reset-totp$/);
  if (resetTotpMatch && method === "POST") {
    const id = Number(resetTotpMatch[1]);
    const existing = getUserById(id);
    if (!existing) return writeAdminJsonError(res, 404, "Not found");
    const { adminResetUserTotp } = await import("../auth/totp.js");
    const { deleteUserSessions } = await import("../db/index.js");
    adminResetUserTotp(id);
    deleteUserSessions(id);
    const user = getUserById(id);
    const { publicLevelInfo } = await import("../db/userLevel.js");
    return json(res, 200, {
      ok: true,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        auth_source: user.auth_source,
        enabled: !!user.enabled,
        has_password: !!(user.password_hash && String(user.password_hash).trim()),
        totp_enabled: false,
        experience_points: user.experience_points ?? 0,
        block_guest_action_xp: !!user.block_guest_action_xp,
        level: publicLevelInfo(user),
      },
    });
  }

  const resetXpMatch = pathname.match(/^\/api\/admin\/users\/(\d+)\/reset-xp$/);
  if (resetXpMatch && method === "POST") {
    const id = Number(resetXpMatch[1]);
    const { resetUserXp, publicLevelInfo } = await import("../db/userLevel.js");
    const existing = getUserById(id);
    if (!existing) return writeAdminJsonError(res, 404, "Not found");
    resetUserXp(id);
    const user = getUserById(id);
    return json(res, 200, {
      ok: true,
      user: {
        id: user.id,
        username: user.username,
        experience_points: user.experience_points ?? 0,
        level: publicLevelInfo(user),
      },
    });
  }

  if (pathname === "/api/admin/oidc" && method === "GET") {
    const { normalizeOidcConfig } = await import("../auth/oidcUser.js");
    const oidc = normalizeOidcConfig(getSetting("oidc", { enabled: false }));
    return json(res, 200, {
      oidc: {
        ...oidc,
        clientSecret: oidc.clientSecret ? "********" : "",
        providerAdminToken: oidc.providerAdminToken ? "********" : "",
      },
      mappings: listOidcGroupMappings(),
      oidcOnlyUserCount: countOidcOnlyUsers(),
    });
  }

  if (pathname === "/api/admin/oidc/refresh-legacy-emails" && method === "POST") {
    const { oidcConfigForRuntime } = await import("../auth/oidcUser.js");
    const { refreshAllLegacyOidcEmails } = await import("../auth/oidcEmailRefresh.js");
    const oidc = oidcConfigForRuntime(getSetting("oidc", { enabled: false }));
    if (oidc.enabled !== true) {
      return writeAdminJsonError(res, 400, "OIDC must be enabled to refresh SSO emails");
    }
    const summary = await refreshAllLegacyOidcEmails(oidc);
    return json(res, 200, { ok: true, summary });
  }

  if (pathname === "/api/admin/oidc" && method === "PUT") {
    try {
      const body = await readBody(req);
      const { mergeOidcConfigUpdate, normalizeOidcConfig } = await import("../auth/oidcUser.js");
      const current = normalizeOidcConfig(getSetting("oidc", { enabled: false }));
      const next = mergeOidcConfigUpdate(current, body.oidc ?? {});
      if (next.enabled === true && !String(next.clientSecret || "").trim()) {
        return writeAdminJsonError(
          res,
          400,
          "Client secret is required when OIDC is enabled. Paste it from your identity provider and save again.",
        );
      }
      setSetting("oidc", next);
      if (Array.isArray(body.mappings)) {
        replaceOidcGroupMappings(body.mappings);
      }
      return json(res, 200, { ok: true });
    } catch (e) {
      console.error("[admin] save OIDC failed:", e);
      return writeAdminJsonError(res, 400, "Invalid request");
    }
  }

  if (pathname === "/api/admin/oidc/mappings" && method === "POST") {
    const body = await readBody(req);
    if (!body.oidc_group || !body.role) return writeAdminJsonError(res, 400, "Missing fields");
    setOidcGroupMapping(body.oidc_group, body.role);
    return json(res, 200, { ok: true });
  }

  const mapDel = pathname.match(/^\/api\/admin\/oidc\/mappings\/(.+)$/);
  if (mapDel && method === "DELETE") {
    removeOidcGroupMapping(decodeURIComponent(mapDel[1]));
    return json(res, 200, { ok: true });
  }

  if (pathname === "/api/admin/discord/whitelist" && method === "GET") {
    return json(res, 200, { entries: listWhitelist() });
  }

  if (pathname === "/api/admin/discord/whitelist" && method === "POST") {
    const body = await readBody(req);
    if (!body.guild_id) return writeAdminJsonError(res, 400, "guild_id required");
    upsertWhitelistEntry(String(body.guild_id), body.label, body.enabled !== false);
    return json(res, 200, { ok: true });
  }

  const wlDel = pathname.match(/^\/api\/admin\/discord\/whitelist\/(.+)$/);
  if (wlDel && method === "DELETE") {
    removeWhitelistEntry(decodeURIComponent(wlDel[1]));
    return json(res, 200, { ok: true });
  }

  if (pathname === "/api/admin/settings" && method === "GET") {
    return json(res, 200, {
      publicBaseUrl: getSetting("publicBaseUrl", ""),
      allowedOrigins: getSetting("allowedOrigins", ["*"]),
      maintenanceMode: getSetting("maintenanceMode", false),
      database: { type: "sqlite", path: "storage/radio.db" },
      branding: getBrandingSettings(),
      integrations: integrationsAdminPayload(),
      leveling: {
        guestActionsGrantXp: getSetting("leveling.guestActionsGrantXp", true) !== false,
        blockGuestXpMatchingStageIp:
          getSetting("leveling.blockGuestXpMatchingStageIp", true) !== false,
      },
      updates: getContainerUpdateSettings(),
      build: getBuildInfo(),
      security: securitySettingsAdminPayload(),
      ...operationalSettingsAdminPayload(),
    });
  }

  if (pathname === "/api/admin/container-updates" && method === "GET") {
    const status = await checkForContainerUpdate();
    return json(res, 200, status);
  }

  if (pathname === "/api/admin/voice-bot" && method === "GET") {
    return json(res, 200, voiceBotPayload());
  }

  if (pathname === "/api/admin/voice-bot/status" && method === "GET") {
    return json(res, 200, { runtime: getVoiceBotRuntimeStatus() });
  }

  if (pathname === "/api/admin/voice-bot/verify" && method === "POST") {
    try {
      const body = await readBody(req);
      const { clientId, botToken } = resolveVoiceBotCredentials(body);
      const result = await verifyVoiceBotCredentials({ clientId, botToken });
      if (!result.ok) {
        return writeAdminJsonFailure(
          res,
          400,
          voiceBotClientError(result, "Could not verify Discord credentials"),
        );
      }

      const current = getSetting("voiceBot", {});
      const fingerprint = credentialsFingerprint(clientId, botToken);
      setSetting("voiceBot", {
        ...current,
        clientId,
        botToken,
        verified: {
          at: Date.now(),
          botId: result.botId,
          botUsername: result.botUsername,
          applicationId: result.applicationId,
          applicationName: result.applicationName,
          fingerprint,
        },
      });

      const autoStart = maybeAutoStartManagedVoiceBot({ reason: "verify" });

      return json(res, 200, {
        ok: true,
        botUsername: result.botUsername,
        botId: result.botId,
        applicationName: result.applicationName,
        voiceBot: voiceBotPayload(),
        autoStart,
        runtime: getVoiceBotRuntimeStatus(),
      });
    } catch (e) {
      console.error("[admin] verify voice bot failed:", e);
      return writeAdminJsonFailure(res, 400, "Invalid request");
    }
  }

  if (pathname === "/api/admin/voice-bot/start" && method === "POST") {
    const voiceBot = getVoiceBotConfig();
    if (!voiceBot.clientId || !voiceBot.botToken) {
      return writeAdminJsonFailure(res, 400, "Configure Application ID and bot token first");
    }
    if (!voiceBot.verified?.at) {
      return writeAdminJsonFailure(res, 400, "Verify credentials before starting the voice bot");
    }
    const fp = credentialsFingerprint(voiceBot.clientId, voiceBot.botToken);
    if (voiceBot.verified.fingerprint && voiceBot.verified.fingerprint !== fp) {
      return writeAdminJsonFailure(
        res,
        400,
        "Credentials changed since last verification — verify again",
      );
    }
    const result = startManagedVoiceBot();
    if (!result.ok) {
      return writeAdminJsonFailure(res, 400, voiceBotClientError(result));
    }
    return json(res, 200, { ...result, runtime: getVoiceBotRuntimeStatus() });
  }

  if (pathname === "/api/admin/voice-bot/stop" && method === "POST") {
    const result = stopManagedVoiceBot();
    if (!result.ok) {
      return writeAdminJsonFailure(res, 400, voiceBotClientError(result));
    }
    return json(res, 200, { ...result, runtime: getVoiceBotRuntimeStatus() });
  }

  if (pathname === "/api/admin/voice-bot" && method === "PUT") {
    try {
      const body = await readBody(req);
      const { clientId, botToken, current } = resolveVoiceBotCredentials(body);
      const next = {
        ...current,
        clientId,
        enabled: body.enabled != null ? !!body.enabled : current.enabled !== false,
        botToken,
      };
      if (body.publicBaseUrl != null) {
        setSetting(
          "publicBaseUrl",
          String(body.publicBaseUrl).trim().replace(/\/+$/, ""),
        );
      }
      if (body.messageCleanup != null) {
        next.messageCleanup = normalizeVoiceMessageCleanupSettings(body.messageCleanup);
      }
      const fp = credentialsFingerprint(clientId, botToken);
      if (current.verified?.fingerprint && current.verified.fingerprint !== fp) {
        delete next.verified;
      }
      setSetting("voiceBot", next);
      const autoStart = maybeAutoStartManagedVoiceBot({ reason: "save" });
      return json(res, 200, { ok: true, voiceBot: voiceBotPayload(), autoStart });
    } catch (e) {
      console.error("[admin] save voice bot failed:", e);
      return writeAdminJsonError(res, 400, "Invalid request");
    }
  }

  // ---- Fluxer bot ----
  if (pathname === "/api/admin/fluxer-bot" && method === "GET") {
    return json(res, 200, fluxerBotPayload());
  }

  if (pathname === "/api/admin/fluxer-bot/status" && method === "GET") {
    return json(res, 200, { runtime: getFluxerBotRuntimeStatus() });
  }

  if (pathname === "/api/admin/fluxer-bot/verify" && method === "POST") {
    try {
      const body = await readBody(req);
      const current = getSetting("fluxerBot", {});
      const botToken = mergeSecretField(body.botToken, current.botToken);
      const instanceUrl =
        body.instanceUrl != null
          ? String(body.instanceUrl).trim().replace(/\/+$/, "")
          : current.instanceUrl || "";
      const result = await verifyFluxerBotCredentials({ botToken, instanceUrl });
      if (!result.ok) {
        return writeAdminJsonFailure(
          res,
          400,
          voiceBotClientError(result, "Could not verify Fluxer bot token"),
        );
      }

      const fingerprint = credentialsFingerprint("fluxer", botToken);
      setSetting("fluxerBot", {
        ...current,
        botToken,
        instanceUrl: result.instanceUrl || instanceUrl,
        verified: {
          at: Date.now(),
          botId: result.botId,
          botUsername: result.botUsername,
          fingerprint,
        },
      });

      const autoStart = maybeAutoStartManagedVoiceBot({ reason: "fluxer-verify" });

      return json(res, 200, {
        ok: true,
        botUsername: result.botUsername,
        botId: result.botId,
        fluxerBot: fluxerBotPayload(),
        autoStart,
        runtime: getFluxerBotRuntimeStatus(),
      });
    } catch (e) {
      console.error("[admin] verify fluxer bot failed:", e);
      return writeAdminJsonFailure(res, 400, "Invalid request");
    }
  }

  if (pathname === "/api/admin/fluxer-bot/start" && method === "POST") {
    const fluxerBot = getFluxerBotConfig();
    if (!fluxerBot.botToken) {
      return writeAdminJsonFailure(res, 400, "Save a Fluxer bot token first");
    }
    if (!fluxerBot.verified?.at) {
      return writeAdminJsonFailure(res, 400, "Verify the Fluxer token before starting the bot");
    }
    const fp = credentialsFingerprint("fluxer", fluxerBot.botToken);
    if (fluxerBot.verified.fingerprint && fluxerBot.verified.fingerprint !== fp) {
      return writeAdminJsonFailure(
        res,
        400,
        "Token changed since last verification — verify again",
      );
    }
    const result = startManagedVoiceBot();
    if (!result.ok) {
      return writeAdminJsonFailure(res, 400, voiceBotClientError(result));
    }
    return json(res, 200, { ...result, runtime: getFluxerBotRuntimeStatus() });
  }

  if (pathname === "/api/admin/fluxer-bot/stop" && method === "POST") {
    const result = stopManagedVoiceBot();
    if (!result.ok) {
      return writeAdminJsonFailure(res, 400, voiceBotClientError(result));
    }
    return json(res, 200, { ...result, runtime: getFluxerBotRuntimeStatus() });
  }

  if (pathname === "/api/admin/fluxer-bot" && method === "PUT") {
    try {
      const body = await readBody(req);
      const current = getSetting("fluxerBot", {});
      const botToken = mergeSecretField(body.botToken, current.botToken);
      const next = {
        ...current,
        botToken,
        enabled: body.enabled != null ? !!body.enabled : current.enabled !== false,
      };
      if (body.prefix != null) next.prefix = normalizeFluxerPrefix(body.prefix);
      if (body.instanceUrl != null) {
        next.instanceUrl = String(body.instanceUrl).trim().replace(/\/+$/, "");
      }
      const fp = credentialsFingerprint("fluxer", botToken);
      if (current.verified?.fingerprint && current.verified.fingerprint !== fp) {
        delete next.verified;
      }
      setSetting("fluxerBot", next);
      const autoStart = maybeAutoStartManagedVoiceBot({ reason: "fluxer-save" });
      return json(res, 200, { ok: true, fluxerBot: fluxerBotPayload(), autoStart });
    } catch (e) {
      console.error("[admin] save fluxer bot failed:", e);
      return writeAdminJsonError(res, 400, "Invalid request");
    }
  }

  if (pathname === "/api/admin/fluxer/whitelist" && method === "GET") {
    return json(res, 200, { entries: listFluxerWhitelist() });
  }

  if (pathname === "/api/admin/fluxer/whitelist" && method === "POST") {
    const body = await readBody(req);
    if (!body.guild_id) return writeAdminJsonError(res, 400, "guild_id required");
    upsertFluxerWhitelistEntry(String(body.guild_id), body.label, body.enabled !== false);
    return json(res, 200, { ok: true });
  }

  const fluxerWlDel = pathname.match(/^\/api\/admin\/fluxer\/whitelist\/(.+)$/);
  if (fluxerWlDel && method === "DELETE") {
    removeFluxerWhitelistEntry(decodeURIComponent(fluxerWlDel[1]));
    return json(res, 200, { ok: true });
  }

  if (pathname === "/api/admin/stream" && method === "GET") {
    return json(res, 200, {
      listeners: getActiveListenerCount(),
      sessionStreamUrl: "/api/stream",
      note: "Stream is encoded once in-process and fan-out to authenticated listeners. Use share links for guests or OBS.",
    });
  }

  if (pathname === "/api/admin/share-links" && method === "GET") {
    const base = resolvePublicBaseUrl(req);
    const links = listShareLinks().map((row) => {
      const link = enrichShareLink(row, base);
      if (row.created_by) {
        const user = getUserById(Number(row.created_by));
        if (user) {
          link.createdBy = {
            id: user.id,
            username: user.username,
            displayName: publicDisplayName(user),
            role: user.role,
          };
        }
      }
      return link;
    });
    return json(res, 200, {
      links,
      ttlOptions: ADMIN_LISTENER_LINK_TTL,
      listenerTtlOptions: ADMIN_LISTENER_LINK_TTL,
      guestBroadcasterTtlOptions: ADMIN_GUEST_BROADCASTER_TTL,
    });
  }

  if (pathname === "/api/admin/share-links" && method === "POST") {
    try {
      const body = await readBody(req);
      const session = getAppSession(req);
      const guestMode = body.guestMode === "guest_broadcaster" ? "guest_broadcaster" : "listener";
      const creatorRole = session?.user?.role === "admin" ? "admin" : "broadcaster";
      const ttl = resolveTtlForCreate({ role: creatorRole, guestMode, ttl: body.ttl });
      const link = createShareLink({
        label: body.label ? String(body.label).trim() : null,
        linkKind: "ui",
        guestMode,
        ttl,
        createdBy: session?.user?.id ? Number(session.user.id) : null,
        creatorRole,
      });
      const base = resolvePublicBaseUrl(req);
      return json(res, 201, { link: enrichShareLink(link, base) });
    } catch (e) {
      console.error("[admin] create share link failed:", e);
      return writeAdminJsonError(res, 400, "Invalid request");
    }
  }

  const shareDel = pathname.match(/^\/api\/admin\/share-links\/(\d+)$/);
  if (shareDel && method === "DELETE") {
    revokeShareLink(Number(shareDel[1]));
    return json(res, 200, { ok: true });
  }

  if (pathname === "/api/admin/branding/visualizer" && method === "POST") {
    try {
      const body = await readBrandingBody(req);
      const data = String(body.data || "");
      const mimeType = String(body.mimeType || "image/png");
      if (!data) return writeAdminJsonError(res, 400, "Image data required");
      const buffer = Buffer.from(data, "base64");
      saveCustomVisualizer(buffer, mimeType);
      return json(res, 200, { ok: true, branding: getBrandingSettings() });
    } catch (e) {
      console.error("[admin] visualizer upload failed:", e);
      return writeAdminJsonError(res, 400, "Upload failed");
    }
  }

  if (pathname === "/api/admin/settings" && method === "PUT") {
    try {
      const body = await readBody(req);
      if (body.publicBaseUrl != null) setSetting("publicBaseUrl", body.publicBaseUrl);
      if (body.allowedOrigins != null) setSetting("allowedOrigins", body.allowedOrigins);
      if (body.maintenanceMode != null) setSetting("maintenanceMode", !!body.maintenanceMode);
      if (body.branding?.radioDisplayName != null) {
        setSetting(
          "radioDisplayName",
          String(body.branding.radioDisplayName).trim() || "CollabFM Radio",
        );
      }
      if (body.branding && typeof body.branding.hideDeveloperAboutMessage === "boolean") {
        setSetting(
          "branding.hideDeveloperAboutMessage",
          body.branding.hideDeveloperAboutMessage,
        );
      }
      if (body.branding && typeof body.branding.branded2fa === "boolean") {
        setSetting("branding.branded2fa", body.branding.branded2fa);
      }
      if (body.resetBranding) {
        resetBrandingSettings();
      }
      if (body.integrations) {
        saveIntegrationsSettings(body.integrations);
      }
      if (body.leveling && typeof body.leveling.guestActionsGrantXp === "boolean") {
        setSetting("leveling.guestActionsGrantXp", body.leveling.guestActionsGrantXp);
      }
      if (body.leveling && typeof body.leveling.blockGuestXpMatchingStageIp === "boolean") {
        setSetting("leveling.blockGuestXpMatchingStageIp", body.leveling.blockGuestXpMatchingStageIp);
      }
      let security = securitySettingsAdminPayload();
      if (body.security) {
        security = saveSecuritySettings({
          ...(typeof body.security.localLogin2faRequired === "boolean"
            ? { localLogin2faRequired: body.security.localLogin2faRequired }
            : {}),
          ...(typeof body.security.requireLocalPasswordForOidcUsers === "boolean"
            ? { requireLocalPasswordForOidcUsers: body.security.requireLocalPasswordForOidcUsers }
            : {}),
        });
      }
      let updates = getContainerUpdateSettings();
      if (body.updates) {
        updates = saveContainerUpdateSettings(body.updates);
      }
      let operational = operationalSettingsAdminPayload();
      if (body.limits || body.audio) {
        operational = saveOperationalSettings({ limits: body.limits, audio: body.audio });
      }
      return json(res, 200, {
        ok: true,
        branding: getBrandingSettings(),
        integrations: integrationsAdminPayload(),
        leveling: {
          guestActionsGrantXp: getSetting("leveling.guestActionsGrantXp", true) !== false,
          blockGuestXpMatchingStageIp:
            getSetting("leveling.blockGuestXpMatchingStageIp", true) !== false,
        },
        updates,
        build: getBuildInfo(),
        security,
        ...operational,
      });
    } catch (e) {
      console.error("[admin] save settings failed:", e);
      return writeAdminJsonError(res, 400, "Invalid request");
    }
  }

  const adminSession = getAppSession(req);
  const registrationAdminResult = await handleRegistrationAdminRoutes(
    req,
    res,
    pathname,
    method,
    adminSession ? Number(adminSession.user.id) : null,
  );
  if (registrationAdminResult !== false) return registrationAdminResult;

  return writeAdminJsonError(res, 404, "Not found");
}

export async function handlePublicDiscordRoutes(req, res, pathname, method) {
  const wlMatch = pathname.match(/^\/api\/discord\/whitelist\/(.+)$/);
  if (wlMatch && method === "GET") {
    if (!getAppSession(req)) {
      return writeAdminJsonError(res, 401, "Unauthorized");
    }
    const { isGuildWhitelisted } = await import("../db/index.js");
    const guildId = decodeURIComponent(wlMatch[1]);
    return json(res, 200, { guildId, allowed: isGuildWhitelisted(guildId) });
  }
  return false;
}
