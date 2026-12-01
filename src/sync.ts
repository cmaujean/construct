'use strict';
// DIDComm/AEAD Invitations, Multi-Project Bundles, Packet Export/Import, and Relay Sync for Construct.

const { execFileSync, execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function createSyncModule(deps) {
  const {
    dbPath,
    withDb,
    tx,
    nowIso,
    expandHome,
    normalizeProject,
    isCommsChannel,
    normalizeRefs,
    defaultRepoPathInDb,
    ensureMlsGroupInDb,
    detectRepoGitMetaInDb,
    assimilateLdk,
    crdt,
    protocol,
    relay,
  } = deps;

  function resolveInviteCommsChannelInDb(db, project, options) {
    if (options.noComms) return '';
    if (options.commsScope !== undefined && options.commsScope !== null) {
      return crdt.normalizeCommsScope(options.commsScope);
    }
    const existing = db.prepare('SELECT comms_channel FROM mls_groups WHERE project = ?').get(project);
    if (existing && existing.comms_channel !== null && existing.comms_channel !== undefined) {
      return String(existing.comms_channel);
    }
    return '@comms';
  }

  function createInviteBundle(projectInputs, options = {}, file = dbPath()) {
    const rawList = Array.isArray(projectInputs) ? projectInputs : normalizeRefs(projectInputs);
    const seen = new Set();
    const projects = [];
    for (const item of rawList) {
      const p = normalizeProject(String(item || ''));
      if (p === 'global') throw new Error('cannot create a project invite for "global" scope');
      if (isCommsChannel(p)) throw new Error(`cannot include comms channel "${p}" inside a project invite bundle`);
      if (!seen.has(p)) {
        seen.add(p);
        projects.push(p);
      }
    }
    if (!projects.length) {
      throw new Error('at least one project key is required for an invite bundle');
    }
    if (projects.length === 1 && !options.forceBundle) {
      return createInvite(projects[0], options, file);
    }

    return withDb(
      (db) =>
        tx(db, () => {
          let commsChannel;
          if (options.noComms) {
            commsChannel = '';
          } else if (options.commsScope !== undefined && options.commsScope !== null) {
            commsChannel = crdt.normalizeCommsScope(options.commsScope);
          } else {
            const explicitChannels = new Set();
            for (const proj of projects) {
              const existing = db.prepare('SELECT comms_channel FROM mls_groups WHERE project = ?').get(proj);
              if (existing && existing.comms_channel !== null && existing.comms_channel !== undefined) {
                explicitChannels.add(String(existing.comms_channel));
              }
            }
            if (explicitChannels.size > 1) {
              throw new Error(
                `bundle mixes projects with conflicting comms scopes (${[...explicitChannels].join(', ')}); pass --comms-scope <name> or --no-comms`
              );
            }
            commsChannel = explicitChannels.size === 1 ? [...explicitChannels][0] : '@comms';
          }

          const bundleEntries = [];
          const groups = [];
          for (const proj of projects) {
            const detectedGit = detectRepoGitMetaInDb(db, proj, projects.length === 1 ? options.repoDir : undefined);
            const group = ensureMlsGroupInDb(db, proj, { ...options, commsChannel });
            groups.push(group);
            bundleEntries.push({
              project: group.project,
              gitUrl: options.gitUrl !== undefined ? String(options.gitUrl).trim() : detectedGit.gitUrl,
              branch: options.branch !== undefined ? String(options.branch).trim() : detectedGit.branch,
              setupCommands: options.setup ? normalizeRefs(options.setup) : [],
              groupId: group.groupId,
              epoch: group.epoch,
              epochSecret: group.epochSecret,
            });
          }

          const commsGroup = commsChannel
            ? {
                ...ensureMlsGroupInDb(db, commsChannel, { ...options, commsChannel }),
                channel: commsChannel,
              }
            : null;

          const identity = crdt.loadOrCreateIdentity();
          const user = protocol.getCurrentUserInDb(db);
          const inviteUri = crdt.createDidCommInvite(groups[0], identity, user, {
            projects: bundleEntries,
            commsGroup,
            commsChannel,
            noComms: commsChannel === '',
            recipientDhPub: options.recipientDhPub,
          });

          return {
            inviteUri,
            bundle: true,
            project: groups[0].project,
            projects: bundleEntries.map((e) => e.project),
            commsOnly: false,
            noComms: commsChannel === '',
            commsChannel,
            commsGroupId: commsGroup ? commsGroup.groupId : '',
            groupId: groups[0].groupId,
            groupIds: Object.fromEntries(bundleEntries.map((e) => [e.project, e.groupId])),
            epoch: groups[0].epoch,
            fromDid: identity.did,
          };
        }),
      file
    );
  }

  function createInvite(projectInput, options = {}, file = dbPath()) {
    if (Array.isArray(projectInput) || Array.isArray(options.projects)) {
      return createInviteBundle(options.projects || projectInput, options, file);
    }
    if (typeof projectInput === 'string' && projectInput.includes(',') && !isCommsChannel(projectInput)) {
      return createInviteBundle(projectInput, options, file);
    }

    const rawInput = options.comms && !projectInput ? '@comms' : projectInput || (options.comms ? '@comms' : '');
    let project = normalizeProject(rawInput);
    if (project === 'global') {
      throw new Error('cannot create a project invite for "global" scope');
    }
    const isComms = isCommsChannel(project) || Boolean(options.comms);
    if (isComms && options.commsScope !== undefined && options.commsScope !== null) {
      const scoped = crdt.normalizeCommsScope(options.commsScope);
      if (!scoped) throw new Error('cannot combine comms invite with commsScope=none');
      project = scoped;
    }

    return withDb(
      (db) =>
        tx(db, () => {
          const commsChannel = isComms ? project : resolveInviteCommsChannelInDb(db, project, options);
          const detectedGit = isComms ? { gitUrl: '', branch: '', repoDir: '' } : detectRepoGitMetaInDb(db, project, options.repoDir);
          const repoMeta = {
            gitUrl: isComms ? '' : options.gitUrl !== undefined ? String(options.gitUrl).trim() : detectedGit.gitUrl,
            branch: isComms ? '' : options.branch !== undefined ? String(options.branch).trim() : detectedGit.branch,
            setupCommands: isComms ? [] : options.setup ? normalizeRefs(options.setup) : [],
            commsOnly: isComms,
            noComms: !isComms && commsChannel === '',
            commsChannel,
          };
          const group = ensureMlsGroupInDb(db, project, { ...options, commsChannel });
          const commsGroup = isComms
            ? group
            : commsChannel
              ? { ...ensureMlsGroupInDb(db, commsChannel, { ...options, commsChannel }), channel: commsChannel }
              : null;
          const identity = crdt.loadOrCreateIdentity();
          const user = protocol.getCurrentUserInDb(db);
          const inviteUri = crdt.createDidCommInvite(group, identity, user, {
            ...repoMeta,
            commsGroup: isComms ? null : commsGroup,
          });
          return {
            inviteUri,
            bundle: false,
            project: group.project,
            commsOnly: isComms,
            noComms: Boolean(repoMeta.noComms),
            commsChannel,
            commsGroupId: commsGroup ? commsGroup.groupId : '',
            gitUrl: repoMeta.gitUrl,
            branch: repoMeta.branch,
            setupCommands: repoMeta.setupCommands,
            groupId: group.groupId,
            epoch: group.epoch,
            fromDid: identity.did,
          };
        }),
      file
    );
  }

  function validateGitCloneParams(gitUrl, branch = '') {
    const url = String(gitUrl || '').trim();
    const br = String(branch || '').trim();
    if (!url) return true;
    if (url.startsWith('-') || /^ext::/i.test(url) || /[\r\n\0]/.test(url)) {
      throw new Error(`unsafe gitUrl rejected by Construct security guard: "${url}"`);
    }
    if (br && (br.startsWith('-') || br.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(br))) {
      throw new Error(`unsafe git branch rejected by Construct security guard: "${br}"`);
    }
    return true;
  }

  function resolveBundleProjectTargetDirInDb(db, project, gitUrl, options) {
    const existingHead = db.prepare('SELECT repo FROM heads WHERE project = ?').get(project);
    if (existingHead && existingHead.repo) return path.resolve(expandHome(existingHead.repo));

    const gitBase = gitUrl ? path.basename(String(gitUrl).replace(/\/+$/, '').replace(/\.git$/i, '')) : '';
    const projBase = project.includes('/') ? project.split('/').pop() : project;

    if (options.targetDir) {
      const baseDir = path.resolve(expandHome(options.targetDir));
      const baseName = path.basename(baseDir).toLowerCase();
      const pLower = project.toLowerCase();
      if (pLower === baseName) return baseDir;
      if (pLower.startsWith(`${baseName}/`)) {
        return path.join(baseDir, ...project.slice(baseName.length + 1).split('/'));
      }
      const candidates = [
        gitBase ? path.join(baseDir, gitBase) : '',
        path.join(baseDir, projBase),
        gitBase ? path.join(path.dirname(baseDir), gitBase) : '',
        path.join(path.dirname(baseDir), projBase),
      ].filter(Boolean);
      for (const c of candidates) {
        if (fs.existsSync(c)) return c;
      }
      if (options.srcRoot) return path.join(expandHome(options.srcRoot), ...project.split('/'));
      return path.join(baseDir, ...project.split('/'));
    }

    if (options.srcRoot) return path.join(expandHome(options.srcRoot), ...project.split('/'));
    const fromDb = defaultRepoPathInDb(db, project);
    return fromDb ? path.resolve(expandHome(fromDb)) : '';
  }

  function joinInvite(inviteUri, options = {}, file = dbPath()) {
    const invite = crdt.parseAndVerifyDidCommInvite(inviteUri);
    const b = invite.body;
    const isBundle = b.goal_code === 'construct.mls.join.bundle' && Array.isArray(b.projects) && b.projects.length > 0;
    const commsChannel = b.noComms
      ? ''
      : String(b.commsGroup?.channel || b.commsChannel || '@comms').trim().toLowerCase();

    if (isBundle) {
      const entries = b.projects.map((rawEntry) => {
        const proj = normalizeProject(rawEntry.project);
        if (proj === 'global' || isCommsChannel(proj)) {
          throw new Error(`refusing bundle invite entry for "${proj}"`);
        }
        validateGitCloneParams(rawEntry.gitUrl || '', rawEntry.branch || '');
        return { ...rawEntry, project: proj };
      });

      const resolvedTargets = new Map();
      withDb((db) => {
        for (const entry of entries) {
          resolvedTargets.set(entry.project, resolveBundleProjectTargetDirInDb(db, entry.project, entry.gitUrl || '', options));
        }
      }, file);

      const clonedProjects = [];
      const setupProjects = [];
      for (const entry of entries) {
        const tDir = resolvedTargets.get(entry.project) || '';
        if (!tDir && entry.gitUrl && options.clone !== false) {
          throw new Error(
            `no local target directory or workspace_root configured to clone "${entry.project}" (${entry.gitUrl}). Pass --dir <workspace_dir> or --no-clone, or set your workspace root via "construct user set <id> --workspace-root <dir>".`
          );
        }
        if (tDir && !fs.existsSync(tDir) && entry.gitUrl && options.clone !== false) {
          fs.mkdirSync(path.dirname(tDir), { recursive: true });
          const cloneArgs = ['clone'];
          if (entry.branch) cloneArgs.push('--branch', entry.branch);
          cloneArgs.push('--', entry.gitUrl, tDir);
          execFileSync('git', cloneArgs, {
            encoding: 'utf8',
            stdio: 'pipe',
            windowsHide: true,
          });
          clonedProjects.push(entry.project);
        }
        if (tDir && fs.existsSync(tDir) && Array.isArray(entry.setupCommands) && entry.setupCommands.length > 0 && options.runSetup) {
          for (const cmd of entry.setupCommands) {
            execSync(cmd, { cwd: tDir, stdio: 'pipe', windowsHide: true });
          }
          setupProjects.push(entry.project);
        }
      }

      const res = withDb(
        (db) =>
          tx(db, () => {
            const identity = crdt.loadOrCreateIdentity();
            const user = protocol.getCurrentUserInDb(db);
            const selfMember = {
              did: identity.did,
              userId: user?.id || protocol.detectOsUsername(),
              signPub: identity.signPub,
              dhPub: identity.dhPub,
              latticeV2: true,
            };
            const members = [b.inviterMember];
            if (!members.some((m) => m.did === selfMember.did)) {
              members.push(selfMember);
            }
            const now = nowIso();

            const upsertStmt = db.prepare(
              `INSERT INTO mls_groups (project, group_id, epoch, epoch_secret, members, relays, last_sync_hlc, comms_channel, updated)
               VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)
               ON CONFLICT(project) DO UPDATE SET
                 group_id = excluded.group_id,
                 epoch = excluded.epoch,
                 epoch_secret = excluded.epoch_secret,
                 members = excluded.members,
                 relays = excluded.relays,
                 comms_channel = excluded.comms_channel,
                 updated = excluded.updated`
            );

            const joinedProjects = [];
            for (const entry of entries) {
              upsertStmt.run(
                entry.project,
                entry.groupId,
                Number(entry.epoch),
                entry.epochSecret,
                JSON.stringify(members),
                JSON.stringify(b.relays || crdt.DEFAULT_RELAYS),
                commsChannel,
                now
              );
              const tDir = resolvedTargets.get(entry.project) || '';
              if (tDir) {
                db.prepare(
                  `INSERT INTO heads (project, repo, state, next, updated)
                   VALUES (?, ?, '', '', ?)
                   ON CONFLICT(project) DO UPDATE SET repo = excluded.repo`
                ).run(entry.project, tDir, now);
              }
              crdt.backfillProjectCrdtLogInDb(db, entry.project);
              joinedProjects.push({
                project: entry.project,
                group: crdt.hydrateMlsGroup(db.prepare('SELECT * FROM mls_groups WHERE project = ?').get(entry.project)),
                targetDir: tDir,
                cloned: clonedProjects.includes(entry.project),
                setupRan: setupProjects.includes(entry.project),
              });
            }

            if (!b.noComms && commsChannel && b.commsGroup && b.commsGroup.groupId && b.commsGroup.epochSecret) {
              upsertStmt.run(
                commsChannel,
                b.commsGroup.groupId,
                Number(b.commsGroup.epoch || 1),
                b.commsGroup.epochSecret,
                JSON.stringify(members),
                JSON.stringify(b.relays || crdt.DEFAULT_RELAYS),
                commsChannel,
                now
              );
            }

            return {
              bundle: true,
              projects: joinedProjects,
              group: joinedProjects[0].group,
              inviter: {
                did: invite.from,
                userId: invite.fromUser,
                name: invite.fromName,
              },
              commsOnly: false,
              noComms: commsChannel === '',
              commsChannel,
              gitUrl: entries[0]?.gitUrl || '',
              branch: entries[0]?.branch || '',
              targetDir: joinedProjects[0]?.targetDir || '',
              cloned: clonedProjects.length > 0,
              setupRan: setupProjects.length > 0,
            };
          }),
        file
      );

      const assimilatedList = [];
      for (const jp of res.projects) {
        if (jp.targetDir && fs.existsSync(jp.targetDir)) {
          const candidate = assimilateLdk(jp.targetDir, { project: jp.project }, file);
          if (candidate.found) assimilatedList.push({ project: jp.project, ...candidate });
        }
      }
      return {
        ...res,
        assimilated: assimilatedList[0] || null,
        assimilatedProjects: assimilatedList,
      };
    }

    const project = normalizeProject(b.project);
    if (project === 'global') {
      throw new Error('refusing invite for "global" scope');
    }
    const isComms = isCommsChannel(project);
    if (!isComms) {
      validateGitCloneParams(b.gitUrl, b.branch);
    }

    const resolvedTargetDir = isComms
      ? ''
      : withDb((db) => {
          if (options.targetDir) return path.resolve(expandHome(options.targetDir));
          if (options.srcRoot) return path.join(expandHome(options.srcRoot), ...project.split('/'));
          const fromDb = defaultRepoPathInDb(db, project);
          if (fromDb) return path.resolve(expandHome(fromDb));
          return '';
        }, file);

    const targetDir = resolvedTargetDir;
    let cloned = false;
    let setupRan = false;

    if (!isComms && !targetDir && b.gitUrl && options.clone !== false) {
      throw new Error(
        `no local target directory or workspace_root configured to clone "${project}" (${b.gitUrl}). Pass --dir <target_path> or set your workspace root via "construct user set <id> --workspace-root <dir>".`
      );
    }

    if (!isComms && targetDir && !fs.existsSync(targetDir) && b.gitUrl && options.clone !== false) {
      fs.mkdirSync(path.dirname(targetDir), { recursive: true });
      const cloneArgs = ['clone'];
      if (b.branch) cloneArgs.push('--branch', b.branch);
      cloneArgs.push('--', b.gitUrl, targetDir);
      execFileSync('git', cloneArgs, {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
      });
      cloned = true;
    }

    if (!isComms && targetDir && fs.existsSync(targetDir) && Array.isArray(b.setupCommands) && b.setupCommands.length > 0 && options.runSetup) {
      for (const cmd of b.setupCommands) {
        execSync(cmd, { cwd: targetDir, stdio: 'pipe', windowsHide: true });
      }
      setupRan = true;
    }

    const res = withDb(
      (db) =>
        tx(db, () => {
          const identity = crdt.loadOrCreateIdentity();
          const user = protocol.getCurrentUserInDb(db);
          const selfMember = {
            did: identity.did,
            userId: user?.id || protocol.detectOsUsername(),
            signPub: identity.signPub,
            dhPub: identity.dhPub,
            latticeV2: true,
          };
          const members = [b.inviterMember];
          if (!members.some((m) => m.did === selfMember.did)) {
            members.push(selfMember);
          }
          const now = nowIso();
          const storedCommsChannel = isComms ? project : commsChannel;

          db.prepare(
            `INSERT INTO mls_groups (project, group_id, epoch, epoch_secret, members, relays, last_sync_hlc, comms_channel, updated)
             VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)
             ON CONFLICT(project) DO UPDATE SET
               group_id = excluded.group_id,
               epoch = excluded.epoch,
               epoch_secret = excluded.epoch_secret,
               members = excluded.members,
               relays = excluded.relays,
               comms_channel = excluded.comms_channel,
               updated = excluded.updated`
          ).run(
            project,
            b.groupId,
            Number(b.epoch),
            b.epochSecret,
            JSON.stringify(members),
            JSON.stringify(b.relays || crdt.DEFAULT_RELAYS),
            storedCommsChannel,
            now
          );

          if (!isComms && !b.noComms && commsChannel && b.commsGroup && b.commsGroup.groupId && b.commsGroup.epochSecret) {
            db.prepare(
              `INSERT INTO mls_groups (project, group_id, epoch, epoch_secret, members, relays, last_sync_hlc, comms_channel, updated)
               VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)
               ON CONFLICT(project) DO UPDATE SET
                 group_id = excluded.group_id,
                 epoch = excluded.epoch,
                 epoch_secret = excluded.epoch_secret,
                 members = excluded.members,
                 relays = excluded.relays,
                 comms_channel = excluded.comms_channel,
                 updated = excluded.updated`
            ).run(
              commsChannel,
              b.commsGroup.groupId,
              Number(b.commsGroup.epoch || 1),
              b.commsGroup.epochSecret,
              JSON.stringify(members),
              JSON.stringify(b.relays || crdt.DEFAULT_RELAYS),
              commsChannel,
              now
            );
          }

          if (!isComms && targetDir) {
            db.prepare(
              `INSERT INTO heads (project, repo, state, next, updated)
               VALUES (?, ?, '', '', ?)
               ON CONFLICT(project) DO UPDATE SET repo = excluded.repo`
            ).run(project, targetDir, now);
          }

          if (!isComms) {
            crdt.backfillProjectCrdtLogInDb(db, project);
          }
          return {
            bundle: false,
            group: crdt.hydrateMlsGroup(db.prepare('SELECT * FROM mls_groups WHERE project = ?').get(project)),
            inviter: {
              did: invite.from,
              userId: invite.fromUser,
              name: invite.fromName,
            },
            commsOnly: isComms,
            noComms: Boolean(b.noComms),
            commsChannel: storedCommsChannel,
            gitUrl: isComms ? '' : b.gitUrl || '',
            branch: isComms ? '' : b.branch || '',
            targetDir,
            cloned,
            setupRan,
          };
        }),
      file
    );

    let assimilated = null;
    if (!isComms && targetDir && fs.existsSync(targetDir)) {
      const candidate = assimilateLdk(targetDir, { project }, file);
      if (candidate.found) assimilated = candidate;
    }

    return { ...res, assimilated };
  }

  function exportEncryptedPacket(projectInput, options = {}, file = dbPath()) {
    const project = normalizeProject(projectInput);
    if (project === 'global') {
      throw new Error('refusing to export "global" scope in a project packet (prevents cross-project bleed)');
    }
    const isComms = isCommsChannel(project);
    return withDb(
      (db) =>
        tx(db, () => {
          const group = ensureMlsGroupInDb(db, project, options);
          const projectCommsChannel = isComms ? '' : crdt.resolveProjectCommsChannelInDb(db, project);
          const allowMessages = Boolean(options.includeMessages) && projectCommsChannel !== '';
          if (isComms) {
            crdt.backfillProjectCrdtLogInDb(db, project, undefined, {
              freshHlc: Boolean(options.freshCommsBackfill),
              forceRequeue: Boolean(options.forceCommsRequeue),
            });
          } else {
            crdt.backfillProjectCrdtLogInDb(db, project, undefined, {
              bridgeMessages: allowMessages,
              freshHlc: allowMessages,
            });
          }
          const commsGroup =
            !isComms && projectCommsChannel
              ? ensureMlsGroupInDb(db, projectCommsChannel, { ...options, commsChannel: projectCommsChannel })
              : null;
          const commsMeta = commsGroup
            ? {
                channel: projectCommsChannel,
                groupId: commsGroup.groupId,
                epoch: commsGroup.epoch,
                epochSecret: commsGroup.epochSecret,
                relays: commsGroup.relays,
              }
            : null;

          const sinceHlc = options.sinceHlc || '';
          const rows = db
            .prepare('SELECT * FROM crdt_log WHERE project = ? AND hlc > ? ORDER BY hlc ASC')
            .all(project, sinceHlc);

          const identity = crdt.loadOrCreateIdentity();
          const rawOps = rows
            .filter((r) => !options.onlyLocal || r.author_did === identity.did)
            .map((r) => ({
              opId: r.op_id,
              hlc: r.hlc,
              project: r.project,
              authorDid: r.author_did,
              entity: r.entity,
              recordUid: r.record_uid,
              payload: JSON.parse(r.payload),
            }))
            .filter((op) => {
              if (op.project !== project) return false;
              if (isComms) return op.entity === 'message' || op.entity === 'message_tombstone';
              if (!options.includeMessages && (op.entity === 'message' || op.entity === 'message_tombstone')) return false;
              return op.entity !== 'gotcha' || op.payload.scope === project;
            });

          const dedupedByRecord = new Map();
          for (const op of rawOps) {
            dedupedByRecord.set(`${op.entity}:${op.recordUid}`, op);
          }
          const ops = [...dedupedByRecord.values()].sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0));
          const peerMembers = (group.members || []).filter((m) => m && m.did && m.did !== identity.did);
          const useLegacyJson =
            options.legacyJson !== undefined
              ? Boolean(options.legacyJson)
              : peerMembers.length > 0
                ? peerMembers.some((m) => !m.latticeV2)
                : isComms;

          const envelope = crdt.sealMlsApplicationMessage(
            group,
            identity,
            {
              project,
              opCount: ops.length,
              ops,
              ...(commsMeta ? { commsGroup: commsMeta } : {}),
            },
            { legacyJson: useLegacyJson }
          );

          const chunkOrderedOps = [...ops].sort((a, b) => {
            const prio = (e) => (e === 'message' ? 0 : e === 'head' ? 1 : 2);
            const pa = prio(a.entity);
            const pb = prio(b.entity);
            if (pa !== pb) return pa - pb;
            return a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0;
          });

          const MAX_CHUNK_JSON_BYTES = 16000;
          const envelopes = [];
          let currentChunk = [];
          let currentBytes = 0;
          for (const op of chunkOrderedOps) {
            const opBytes = JSON.stringify(op).length;
            if (currentChunk.length > 0 && currentBytes + opBytes > MAX_CHUNK_JSON_BYTES) {
              envelopes.push({
                maxHlc: currentChunk.reduce((m, x) => (x.hlc > m ? x.hlc : m), ''),
                envelope: crdt.sealMlsApplicationMessage(
                  group,
                  identity,
                  {
                    project,
                    opCount: currentChunk.length,
                    ops: currentChunk,
                    ...(commsMeta ? { commsGroup: commsMeta } : {}),
                  },
                  { legacyJson: useLegacyJson }
                ),
              });
              currentChunk = [];
              currentBytes = 0;
            }
            currentChunk.push(op);
            currentBytes += opBytes;
          }
          if (currentChunk.length > 0) {
            envelopes.push({
              maxHlc: currentChunk.reduce((m, x) => (x.hlc > m ? x.hlc : m), ''),
              envelope: crdt.sealMlsApplicationMessage(
                group,
                identity,
                {
                  project,
                  opCount: currentChunk.length,
                  ops: currentChunk,
                  ...(commsMeta ? { commsGroup: commsMeta } : {}),
                },
                { legacyJson: useLegacyJson }
              ),
            });
          }

          return {
            envelope,
            envelopes,
            ops,
            token: `construct://packet/${Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url')}`,
            opCount: ops.length,
            maxHlc: ops.length ? ops[ops.length - 1].hlc : sinceHlc,
          };
        }),
      file
    );
  }

  function importEncryptedPacket(packetInput, file = dbPath()) {
    let envelope = packetInput;
    if (typeof packetInput === 'string') {
      const cleaned = packetInput.trim().replace(/^construct:\/\/packet\//, '');
      envelope = cleaned.startsWith('{')
        ? JSON.parse(cleaned)
        : JSON.parse(Buffer.from(cleaned, 'base64url').toString('utf8'));
    }

    return withDb(
      (db) =>
        tx(db, () => {
          const groupRow = db.prepare('SELECT * FROM mls_groups WHERE group_id = ?').get(envelope.groupId);
          if (!groupRow) {
            throw new Error(`unknown MLS group "${envelope.groupId}" (join the project invite first)`);
          }
          const group = crdt.hydrateMlsGroup(groupRow);
          const decrypted = crdt.openMlsApplicationMessage(group, envelope);

          const senderIsV2 = Number(envelope.v) >= 2;
          const existingMember = group.members.find((m) => m.did === envelope.senderDid);
          if (!existingMember) {
            const updatedMembers = [
              ...group.members,
              {
                did: envelope.senderDid,
                userId: 'peer',
                signPub: envelope.senderSignPub,
                dhPub: '',
                latticeV2: senderIsV2,
              },
            ];
            db.prepare('UPDATE mls_groups SET members = ?, updated = ? WHERE group_id = ?').run(
              JSON.stringify(updatedMembers),
              nowIso(),
              group.groupId
            );
          } else if (senderIsV2 && !existingMember.latticeV2) {
            const updatedMembers = group.members.map((m) =>
              m.did === envelope.senderDid ? { ...m, latticeV2: true } : m
            );
            db.prepare('UPDATE mls_groups SET members = ?, updated = ? WHERE group_id = ?').run(
              JSON.stringify(updatedMembers),
              nowIso(),
              group.groupId
            );
          }

          if (!isCommsChannel(group.project) && decrypted.commsGroup) {
            crdt.reconcileCommsGroupInDb(db, group, envelope, decrypted.commsGroup);
          }

          const applied = crdt.applyCrdtOpsInDb(db, decrypted.ops || [], undefined, group.project);
          return {
            project: group.project,
            senderDid: envelope.senderDid,
            epoch: envelope.epoch,
            totalOps: (decrypted.ops || []).length,
            appliedOps: applied,
          };
        }),
      file
    );
  }

  async function syncProject(projectInput, options = {}, file = dbPath()) {
    const rawProjectInput = String(projectInput || '').trim().toLowerCase();
    if (rawProjectInput === 'comms' && !options._skipExtraScopes) {
      const commsChannels = withDb((db) => {
        const rows = db
          .prepare("SELECT project FROM mls_groups WHERE project = '@comms' OR project LIKE '@comms/scope/%'")
          .all() as Array<{ project: string }>;
        return rows
          .map((r) => String(r.project))
          .filter((p) => p === '@comms' || crdt.isScopedCommsChannel(p));
      }, file);
      if (commsChannels.length > 1 || (commsChannels.length === 1 && commsChannels[0] !== '@comms')) {
        const results = [];
        for (const ch of commsChannels) {
          results.push(await syncProject(ch, { ...options, _skipExtraScopes: true }, file));
        }
        const primary = results.find((r) => r.project === '@comms') || results[0];
        return {
          ...primary,
          packetsFetched: results.reduce((s, r) => s + (r.packetsFetched || 0), 0),
          mergedOps: results.reduce((s, r) => s + (r.mergedOps || 0), 0),
          pushedOps: results.reduce((s, r) => s + (r.pushedOps || 0), 0),
          channelsSynced: results.map((r) => r.project),
        };
      }
    }

    let project = normalizeProject(projectInput);
    const { group, peerCommsGroups } = withDb((db) => {
      let row = db.prepare('SELECT * FROM mls_groups WHERE project = ?').get(project);
      if (!row && project.includes('/')) {
        const repoBase = project.split('/').pop().toLowerCase();
        const allGroups = db.prepare('SELECT * FROM mls_groups').all();
        row = allGroups.find((g) => String(g.project || '').toLowerCase().split('/').pop() === repoBase) || null;
        if (row) project = row.project;
      }
      if (!row) throw new Error(`project "${project}" has no MLS group yet (run "construct invite ${project}" or "construct join <uri>" first)`);
      let peers = [];
      if (isCommsChannel(project)) {
        const peerPattern = project === '@comms' ? '@comms/peer/%' : `${project}/peer/%`;
        peers = db
          .prepare('SELECT * FROM mls_groups WHERE project LIKE ?')
          .all(peerPattern)
          .map((r) => crdt.hydrateMlsGroup(r));
      }
      return { group: crdt.hydrateMlsGroup(row), peerCommsGroups: peers };
    }, file);

    const relays = options.relays ? normalizeRefs(options.relays) : group.relays;
    const { routeTag } = crdt.deriveEpochKeys(group.epochSecret, group.groupId, group.epoch);
    const fetchTimeoutMs = options.timeoutMs || 2500;

    const projectCommsChannel = isCommsChannel(project)
      ? ''
      : group.commsChannel === undefined || group.commsChannel === null
        ? '@comms'
        : String(group.commsChannel);
    const preExported = exportEncryptedPacket(
      project,
      {
        relays,
        sinceHlc: options.full ? '' : group.lastSyncHlc || '',
        onlyLocal: true,
        includeMessages: !isCommsChannel(project) && projectCommsChannel !== '',
        freshCommsBackfill: isCommsChannel(project) && !group.lastSyncHlc,
        forceCommsRequeue: isCommsChannel(project) && !group.lastSyncHlc,
      },
      file
    );
    const preEnvs =
      preExported.opCount > 0 && Array.isArray(preExported.envelopes) && preExported.envelopes.length
        ? preExported.envelopes.map((c) => c.envelope)
        : preExported.opCount > 0
          ? [preExported.envelope]
          : [];
    const localHashes64 = preEnvs
      .map((e) => (e && e.blindHash64 ? BigInt('0x' + e.blindHash64) : 0n))
      .filter((h) => h !== 0n);

    const routeTagsToFetch = [routeTag];
    for (const pg of peerCommsGroups) {
      try {
        const { routeTag: peerTag } = crdt.deriveEpochKeys(pg.epochSecret, pg.groupId, pg.epoch);
        if (peerTag && !routeTagsToFetch.includes(peerTag)) routeTagsToFetch.push(peerTag);
      } catch (_) {}
    }

    const fetchedBatches = await Promise.all(
      routeTagsToFetch.map((tag, idx) =>
        relay.fetchEnvelopesFromRelays(relays, tag, fetchTimeoutMs, idx === 0 ? localHashes64 : [])
      )
    );
    const allEnvelopes = [];
    for (const b of fetchedBatches) {
      for (const env of b.envelopes || []) allEnvelopes.push(env);
    }

    let mergedOps = 0;
    let packetsProcessed = 0;

    for (const env of allEnvelopes) {
      try {
        const res = importEncryptedPacket(env, file);
        mergedOps += res.appliedOps;
        packetsProcessed++;
      } catch (_) {
        // Ignore invalid/foreign packets on the public tag
      }
    }

    const activeGroup = withDb((db) => {
      const r = db.prepare('SELECT * FROM mls_groups WHERE project = ?').get(project);
      return r ? crdt.hydrateMlsGroup(r) : group;
    }, file);
    const activeRelays = options.relays ? normalizeRefs(options.relays) : activeGroup.relays;
    const activeCommsChannel = isCommsChannel(project)
      ? ''
      : activeGroup.commsChannel === undefined || activeGroup.commsChannel === null
        ? '@comms'
        : String(activeGroup.commsChannel);
    const { routeTag: activeRouteTag } = crdt.deriveEpochKeys(
      activeGroup.epochSecret,
      activeGroup.groupId,
      activeGroup.epoch
    );

    const exported = exportEncryptedPacket(
      project,
      {
        relays: activeRelays,
        sinceHlc: options.full ? '' : activeGroup.lastSyncHlc || '',
        onlyLocal: true,
        includeMessages: !isCommsChannel(project) && activeCommsChannel !== '',
        freshCommsBackfill: isCommsChannel(project) && !activeGroup.lastSyncHlc,
        forceCommsRequeue: isCommsChannel(project) && !activeGroup.lastSyncHlc,
      },
      file
    );
    let pushedOk = 0;
    const needsCommsHandshake =
      !isCommsChannel(project) &&
      activeCommsChannel !== '' &&
      exported.opCount === 0 &&
      withDb((db) => {
        const cRow = db.prepare('SELECT members FROM mls_groups WHERE project = ?').get(activeCommsChannel);
        if (!cRow) return true;
        try {
          const cMembers = JSON.parse(cRow.members || '[]');
          return cMembers.length < (activeGroup.members || []).length;
        } catch (_) {
          return true;
        }
      }, file);

    if (exported.opCount > 0 || needsCommsHandshake) {
      const rawEnvs =
        exported.opCount > 0 && Array.isArray(exported.envelopes) && exported.envelopes.length
          ? exported.envelopes.map((c) => c.envelope)
          : [exported.envelope];
      const pubRes = await relay.publishEnvelopesToRelays(activeRelays, activeRouteTag, rawEnvs, options.timeoutMs || 3500);
      pushedOk = pubRes.results.filter((r) => r.ok).length;
      if (pushedOk > 0 && exported.maxHlc) {
        withDb((db) => {
          db.prepare('UPDATE mls_groups SET last_sync_hlc = ?, updated = ? WHERE project = ?').run(
            exported.maxHlc,
            nowIso(),
            project
          );
          crdt.compactProjectCrdtLogInDb(db, project);
        }, file);
      }
    }

    if (!isCommsChannel(project) && activeCommsChannel) {
      const hasCommsGroup = withDb(
        (db) => Boolean(db.prepare('SELECT 1 FROM mls_groups WHERE project = ? LIMIT 1').get(activeCommsChannel)),
        file
      );
      if (hasCommsGroup) {
        try {
          const commsRes = await syncProject(activeCommsChannel, options, file);
          mergedOps += commsRes.mergedOps || 0;
        } catch (_) {}
      }
    }

    return {
      project,
      groupId: activeGroup.groupId,
      epoch: activeGroup.epoch,
      commsChannel: activeCommsChannel,
      relays: activeRelays,
      packetsFetched: packetsProcessed,
      mergedOps,
      pushedOps: exported.opCount,
      relaysAcked: pushedOk,
    };
  }

  return {
    createInvite,
    createInviteBundle,
    validateGitCloneParams,
    joinInvite,
    exportEncryptedPacket,
    importEncryptedPacket,
    syncProject,
  };
}

module.exports = { createSyncModule };
