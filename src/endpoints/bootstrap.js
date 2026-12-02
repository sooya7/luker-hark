import express from 'express';

import { getConfigValue, getImages } from '../util.js';
import { getCharactersSnapshot } from './characters.js';
import { getGroupsSnapshot } from './groups.js';
import { SecretManager } from './secrets.js';
import { buildSettingsResponse } from './settings.js';
import { getExtensionStartupSnapshot } from '../extension-startup.js';

export const router = express.Router();

function setPerformanceHeaders(response) {
    const batchSize = getConfigValue('performance.chatRenderBatching', false, 'boolean')
        ? Math.max(1, Math.min(100, Math.floor(Number(getConfigValue('performance.chatRenderBatchSize', 20, 'number')) || 20))) : 0;
    response.set('X-Luker-Chat-Render-Batch-Size', String(batchSize));
    response.set('X-Luker-Lazy-Character-Avatars', getConfigValue('performance.lazyCharacterAvatars', false, 'boolean') ? '1' : '0');
    response.set('X-Luker-Message-Render-Recovery', getConfigValue('performance.messageRenderRecovery', true, 'boolean') ? '1' : '0');
    response.set('X-Luker-Persistent-Rendered-Image-Claims', getConfigValue('performance.persistentRenderedImageClaims', true, 'boolean') ? '1' : '0');
    const tailEnabled = getConfigValue('performance.chatTailFirstOpen', false, 'boolean');
    response.set('X-Luker-Chat-Tail-First-Open', tailEnabled ? '1' : '0');
    response.set('X-Luker-Chat-Tail-Size', String(tailEnabled
        ? Math.max(50, Math.min(500, Math.floor(Number(getConfigValue('performance.chatTailFirstOpenSize', 150, 'number')) || 150))) : 0));
}

router.get('/bootstrap/metadata', (request, response) => {
    try {
        setPerformanceHeaders(response);
        response.set('Cache-Control', 'no-store');
        return response.send({
            account: request.user.profile.handle,
            enable_extensions: !!getConfigValue('extensions.enabled', true, 'boolean'),
            enable_extensions_auto_update: !!getConfigValue('extensions.autoUpdate', true, 'boolean'),
            enable_accounts: !!getConfigValue('enableUserAccounts', false, 'boolean'),
            secret_state: new SecretManager(request.user.directories).getSecretState(),
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/bootstrap', async (request, response) => {
    try {
        setPerformanceHeaders(response);
        response.set('Cache-Control', 'private, no-store');
        const directories = request.user.directories;
        const handle = request.user.profile.handle;
        const includeSettings = request.body?.includeSettings !== false;
        const charactersPromise = getCharactersSnapshot(directories, { useShallowCharacters: true, handle });
        const groupsPromise = getGroupsSnapshot(handle);
        const extensionsPromise = getConfigValue('extensions.enabled', true, 'boolean')
            ? getExtensionStartupSnapshot(request) : null;
        const settings = includeSettings
            ? await buildSettingsResponse(request, {
                includePresetContents: false,
                includeQuickReplyPresets: false,
                includeThemeContents: false,
            })
            : null;
        const avatars = getImages(directories.avatars);
        // Bootstrap needs the full masked secret metadata so the client can
        // render the key manager without an extra shape conversion step.
        const secret_state = new SecretManager(directories).getSecretState();
        const characters = await charactersPromise;
        const groups = await groupsPromise;

        return response.send({
            ...(settings ? { settings } : {}),
            characters,
            groups,
            avatars,
            secret_state,
            ...(extensionsPromise ? { extensions: await extensionsPromise } : {}),
        });
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
