const AdmZip                = require('adm-zip')
const child_process         = require('child_process')
const crypto                = require('crypto')
const fs                    = require('fs-extra')
const { LoggerUtil }        = require('helios-core')
const { getMojangOS, isLibraryCompatible, mcVersionAtLeast }  = require('helios-core/common')
const { Type }              = require('helios-distribution-types')
const os                    = require('os')
const path                  = require('path')

const ConfigManager            = require('./configmanager')

const logger = LoggerUtil.getLogger('ProcessBuilder')


/**
 * Only forge and fabric are top level mod loaders.
 * 
 * Forge 1.13+ launch logic is similar to fabrics, for now using usingFabricLoader flag to
 * change minor details when needed.
 * 
 * Rewrite of this module may be needed in the future.
 */
class ProcessBuilder {

    constructor(distroServer, vanillaManifest, modManifest, authUser, launcherVersion){
        this.gameDir = path.join(ConfigManager.getInstanceDirectory(), distroServer.rawServer.id)
        this.commonDir = ConfigManager.getCommonDirectory()
        this.server = distroServer
        this.vanillaManifest = vanillaManifest
        this.modManifest = modManifest
        this.authUser = authUser
        this.launcherVersion = launcherVersion
        this.forgeModListFile = path.join(this.gameDir, 'forgeMods.list') // 1.13+
        this.fmlDir = path.join(this.gameDir, 'forgeModList.json')
        this.llDir = path.join(this.gameDir, 'liteloaderModList.json')
        this.libPath = path.join(this.commonDir, 'libraries')

        this.usingLiteLoader = false
        this.usingFabricLoader = false
        this.llPath = null
    }
    
    /**
     * Localiza o modulo do instalador do NeoForge na distribuicao e devolve
     * { path, version }. Assim a versao nao fica hardcoded no codigo: basta
     * atualizar o distribution.json.
     *
     * @returns {{path: string, version: string}|null}
     */
    _resolveNeoForgeInstaller(){
        const mdl = this.server.modules.find(m => {
            const t = m.rawModule.type
            const id = m.rawModule.id || ''
            return t === 'NeoForge' || id.includes('neoforge-installer')
        })
        if(mdl == null){
            return null
        }
        const idParts = (mdl.rawModule.id || '').split(':')
        const version = idParts.length > 0 ? idParts[idParts.length - 1] : 'unknown'
        return { path: mdl.getPath(), version }
    }

    /**
     * Garante que as libraries do NeoForge estao instaladas. Roda o instalador
     * na primeira vez (assincrono, sem travar a UI) e falha com mensagem clara
     * se algo der errado, em vez de deixar o jogo abrir quebrado.
     *
     * @param {function(string):void} onStatus Callback pra mostrar status na UI.
     * @returns {Promise.<void>}
     */
    async installNeoForgeIfNeeded(onStatus = () => {}){
        const installer = this._resolveNeoForgeInstaller()
        if(installer == null){
            return // Servidor nao usa NeoForge.
        }

        // Marcador por versao: se a versao exata ja foi instalada, pula. Assim,
        // ao subir a versao do NeoForge no distro, o instalador roda de novo
        // (o bootstrap generico existir nao basta — libraries mudam por versao).
        const marker = path.join(this.commonDir, `.neoforge-installed-${installer.version}`)
        if(fs.existsSync(marker)){
            return // Esta versao ja esta instalada.
        }

        logger.info(`NeoForge ${installer.version} not installed, running installer...`)
        if(!fs.existsSync(installer.path)){
            const e = new Error('NeoForge installer not found: ' + installer.path)
            e.displayable = 'Instalador do NeoForge nao encontrado. Reinstale o launcher ou verifique os arquivos do modpack.'
            throw e
        }

        onStatus(`Instalando NeoForge ${installer.version} (pode demorar)...`)

        // O instalador precisa de um launcher_profiles.json valido no diretorio.
        const launcherProfilesPath = path.join(this.commonDir, 'launcher_profiles.json')
        if(!fs.existsSync(launcherProfilesPath)){
            fs.writeJsonSync(launcherProfilesPath, {
                profiles: {},
                selectedProfile: null,
                clientToken: crypto.randomBytes(16).toString('hex'),
                authenticationDatabase: {}
            })
            logger.info('Created launcher_profiles.json')
        }

        const javaExe = ConfigManager.getJavaExecutable(this.server.rawServer.id)

        await new Promise((resolve, reject) => {
            const child = child_process.spawn(javaExe, [
                '-jar', installer.path,
                '--installClient', this.commonDir
            ], { cwd: this.commonDir })

            let stderr = ''
            child.stdout.on('data', d => logger.info('[NeoForge installer]', String(d).trim()))
            child.stderr.on('data', d => { stderr += d; logger.warn('[NeoForge installer]', String(d).trim()) })
            child.on('error', err => {
                err.displayable = 'Nao foi possivel rodar o instalador do NeoForge (Java). Verifique se o Java esta ok.'
                reject(err)
            })
            child.on('close', code => {
                if(code === 0){
                    resolve()
                } else {
                    const e = new Error(`NeoForge installer exited with code ${code}. ${stderr.slice(-400)}`)
                    e.displayable = 'Falha ao instalar o NeoForge. Verifique sua conexao e tente novamente.'
                    reject(e)
                }
            })
        })

        const bootstrapPath = path.join(this.commonDir, 'libraries', 'cpw', 'mods', 'bootstraplauncher')
        if(!fs.existsSync(bootstrapPath)){
            const e = new Error('NeoForge installer finished but libraries are missing.')
            e.displayable = 'O NeoForge foi instalado mas os arquivos nao apareceram. Tente novamente.'
            throw e
        }
        // Marca esta versao como instalada pra nao re-rodar o instalador toda vez.
        fs.writeFileSync(marker, new Date().toISOString())
        logger.info(`NeoForge ${installer.version} installed successfully.`)
    }

    /**
     * Extrai um pack (.zip de config/kubejs) pra dentro do gameDir.
     *
     * Guarda um manifesto (arquivo -> crc) do que veio no pack:
     *  - Arquivo que saiu do pack é apagado do PC do jogador.
     *  - Arquivo que o pack NÃO mudou desde a última extração não é reescrito,
     *    então ajustes do jogador (gráficos, keybinds, HUD) sobrevivem até o
     *    admin publicar uma versão nova daquele arquivo.
     *  - kubejs é sempre forçado: scripts precisam bater com o servidor.
     *  - Arquivos que o jogo ou o jogador criaram (nunca vieram no pack) não são tocados.
     *
     * @param {string} srcFile Caminho do .zip.
     * @param {string} extractTo Pasta relativa ao gameDir (ex: 'kubejs').
     */
    extractPack(srcFile, extractTo){
        const destDir = path.resolve(this.gameDir, extractTo)
        if(!destDir.startsWith(path.resolve(this.gameDir) + path.sep)) {
            logger.warn('extractTo fora do gameDir, ignorado:', extractTo)
            return
        }
        fs.ensureDirSync(destDir)
        const force = extractTo === 'kubejs'

        const manifestPath = path.join(this.gameDir, '.rootclient', `pack-${extractTo.replace(/[^\w-]/g, '_')}.json`)
        let previous = {}
        try {
            const m = fs.readJsonSync(manifestPath)
            previous = Array.isArray(m) ? Object.fromEntries(m.map(rel => [rel, null])) : (m.files || {})
        } catch(e) { /* primeira extração */ }

        const zip = new AdmZip(srcFile)
        const current = {}
        let written = 0, kept = 0
        for(const entry of zip.getEntries()) {
            if(entry.isDirectory) continue
            // zips feitos no Windows podem vir com '\' no caminho
            const rel = entry.entryName.replace(/\\/g, '/')
            const abs = path.resolve(destDir, rel)
            if(!abs.startsWith(destDir + path.sep)) {
                logger.warn('Entrada fora da pasta do pack, ignorada:', rel)
                continue
            }
            const crc = entry.header.crc
            current[rel] = crc
            if(!force && previous[rel] === crc && fs.existsSync(abs)) {
                kept++
                continue
            }
            fs.outputFileSync(abs, entry.getData())
            written++
        }

        for(const rel of Object.keys(previous)) {
            if(rel in current) continue
            const abs = path.resolve(destDir, rel)
            if(!abs.startsWith(destDir + path.sep)) continue
            try {
                fs.removeSync(abs)
                logger.info('Removido do pack:', path.join(extractTo, rel))
            } catch(e) {
                logger.warn('Falha ao remover arquivo antigo do pack:', abs, e)
            }
        }

        fs.outputJsonSync(manifestPath, { version: 2, files: current })
        logger.info(`Pack ${extractTo}: ${written} atualizados, ${kept} mantidos (sem mudança no pack).`)
    }

    /**
     * Aplica os presets da versão (campo "presets" do servidor no distribution.json):
     * vídeo do options.txt e chaves de configs de mods (ex: alcance do Distant Horizons
     * na Imersiva, RenderScale na Lite).
     *
     *   "presets": { "version": 1, "files": [
     *     { "file": "options.txt", "format": "options", "set": { "renderDistance": "8" } },
     *     { "file": "config/DistantHorizons.toml", "format": "toml", "set": { "lodChunkRenderDistanceRadius": "128" } } ] }
     *
     * Roda depois dos packs e só uma vez por "version": depois disso o jogador muda o
     * que quiser e o launcher não mexe mais. Subir a "version" no distro reaplica.
     * Os valores são o texto cru que vai no arquivo (strings do options.txt com aspas).
     */
    applyPresets(){
        const presets = this.server.rawServer.presets
        if(!presets || !Array.isArray(presets.files) || !presets.files.length) return
        const markerPath = path.join(this.gameDir, '.rootclient', 'presets.json')
        let applied = null
        try { applied = fs.readJsonSync(markerPath).version } catch(e) { /* nunca aplicado */ }
        if(applied === presets.version) return

        const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        for(const preset of presets.files){
            if(!preset || !preset.file || !preset.set) continue
            const abs = path.resolve(this.gameDir, preset.file)
            if(!abs.startsWith(path.resolve(this.gameDir) + path.sep)) {
                logger.warn('Preset fora do gameDir, ignorado:', preset.file)
                continue
            }
            const exists = fs.existsSync(abs)
            // toml só é editado: criar um sem as seções quebraria o mod.
            if(!exists && preset.format === 'toml') {
                logger.warn('Preset ignorado, arquivo não existe:', preset.file)
                continue
            }
            let text = exists ? fs.readFileSync(abs, 'utf8') : ''
            for(const [key, value] of Object.entries(preset.set)){
                const k = escapeRx(key)
                let rx, line
                switch(preset.format){
                    case 'options':    rx = new RegExp(`^${k}:.*$`, 'm');           line = `${key}:${value}`; break
                    case 'properties': rx = new RegExp(`^${k}=.*$`, 'm');           line = `${key}=${value}`; break
                    case 'toml':       rx = new RegExp(`^(\\s*)${k}\\s*=.*$`, 'm'); line = `${key} = ${value}`; break
                    case 'json':       rx = new RegExp(`"${k}"\\s*:\\s*[^,\\n}]+`); line = `"${key}": ${JSON.stringify(value)}`; break
                    default: logger.warn('Formato de preset desconhecido:', preset.format); continue
                }
                if(rx.test(text)) {
                    text = text.replace(rx, (m, indent) => preset.format === 'toml' ? (indent || '') + line : line)
                } else if(preset.format === 'json') {
                    text = text.trim() ? text.replace(/\{/, `{\n  ${line},`) : `{\n  ${line}\n}\n`
                } else if(preset.format !== 'toml') {
                    // o Minecraft completa o resto do options.txt na primeira abertura
                    if(!text && preset.format === 'options') text = 'version:3955\n'
                    text += (text && !text.endsWith('\n') ? '\n' : '') + line + '\n'
                } else {
                    logger.warn(`Preset: chave ${key} não encontrada em ${preset.file}`)
                }
            }
            fs.outputFileSync(abs, text)
        }
        fs.outputJsonSync(markerPath, { version: presets.version })
        logger.info(`Presets da versão aplicados (v${presets.version}).`)
    }

    /**
     * Copia os mods Fabric e jars de serviço (Sinytra Connector) pra gameDir/mods.
     * Guarda quais arquivos foram colocados pelo launcher, pra tirar os que saíram
     * do distro sem tocar em mods que o jogador colocou na pasta.
     *
     * @param {Array.<Object>} fabricMods Módulos FabricMod/placeInMods habilitados.
     */
    syncConnectorMods(fabricMods){
        const modsDir = path.join(this.gameDir, 'mods')
        const manifestPath = path.join(this.gameDir, '.rootclient', 'connector-mods.json')
        let previous = []
        try { previous = fs.readJsonSync(manifestPath) } catch(e) { /* primeira vez */ }

        const current = []
        if(fabricMods.length) fs.ensureDirSync(modsDir)
        for(const mdl of fabricMods){
            const src = mdl.getPath()
            const name = path.basename(src)
            const dest = path.join(modsDir, name)
            current.push(name)
            const st = fs.existsSync(dest) ? fs.statSync(dest) : null
            if(!st || st.size !== fs.statSync(src).size){
                fs.copySync(src, dest)
                logger.info('Mod na pasta mods/ (Connector):', name)
            }
        }
        for(const name of previous){
            if(current.includes(name)) continue
            const p = path.join(modsDir, path.basename(name))
            try { fs.removeSync(p); logger.info('Mod Fabric removido:', name) } catch(e) { logger.warn('Falha ao remover', p, e) }
        }
        fs.outputJsonSync(manifestPath, current)
    }

    /**
     * Convienence method to run the functions typically used to build a process.
     */
    build(){
    fs.ensureDirSync(this.gameDir)

    for(let mdl of this.server.modules) {
        if(mdl.rawModule.type === 'File') {
            const srcFile = mdl.getPath()
            const extractTo = mdl.rawModule.extractTo
            
            if(!extractTo) continue
            
            if(srcFile.endsWith('.zip')) {
                this.extractPack(srcFile, extractTo)
            }
        }
    }
    try {
        this.applyPresets()
    } catch(e) {
        // preset com problema não pode impedir o jogo de abrir
        logger.warn('Falha ao aplicar presets da versão:', e)
    }

        const tempNativePath = path.join(os.tmpdir(), ConfigManager.getTempNativeFolder(), crypto.pseudoRandomBytes(16).toString('hex'))
        process.throwDeprecation = true
        this.setupLiteLoader()
        logger.info('Using liteloader:', this.usingLiteLoader)
        this.usingFabricLoader = this.server.modules.some(mdl => mdl.rawModule.type === Type.Fabric)
        logger.info('Using fabric loader:', this.usingFabricLoader)
        const modObj = this.resolveModConfiguration(ConfigManager.getModConfiguration(this.server.rawServer.id).mods, this.server.modules)

        // Vão pra pasta mods/ da instância, fora da lista do FML:
        //  - mods Fabric (o Sinytra Connector só acha eles lá);
        //  - jars de serviço do FML (placeInMods, ex: o próprio Connector) — o FML
        //    só carrega locators/transformers da pasta mods/.
        if(!this.usingFabricLoader){
            const inModsFolder = (m) => m.rawModule.type === Type.FabricMod || m.rawModule.placeInMods === true
            this.syncConnectorMods(modObj.fMods.filter(inModsFolder))
            modObj.fMods = modObj.fMods.filter(m => !inModsFolder(m))
        }
        
        // Mod list below 1.13
        // Fabric only supports 1.14+
        if(!mcVersionAtLeast('1.13', this.server.rawServer.minecraftVersion)){
            this.constructJSONModList('forge', modObj.fMods, true)
            if(this.usingLiteLoader){
                this.constructJSONModList('liteloader', modObj.lMods, true)
            }
        }
        
        const uberModArr = modObj.fMods.concat(modObj.lMods)
        let args = this.constructJVMArguments(uberModArr, tempNativePath)

        if(mcVersionAtLeast('1.13', this.server.rawServer.minecraftVersion)){
            //args = args.concat(this.constructModArguments(modObj.fMods))
            args = args.concat(this.constructModList(modObj.fMods))
        }

        // Hide access token
        const loggableArgs = [...args]
        const tokenIdx = loggableArgs.findIndex(x => x === this.authUser.accessToken)
        if(tokenIdx > -1){
            loggableArgs[tokenIdx] = '**********'
        }

        logger.info('Launch Arguments:', loggableArgs)

        const child = child_process.spawn(ConfigManager.getJavaExecutable(this.server.rawServer.id), args, {
            cwd: this.gameDir,
            detached: ConfigManager.getLaunchDetached()
        })

        if(ConfigManager.getLaunchDetached()){
            child.unref()
        }

        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')

        // eco do log do jogo no console só com o DevTools aberto (flag em uicore.js)
        child.stdout.on('data', (data) => {
            if(!globalThis.rcDevtoolsOpen) return
            data.trim().split('\n').forEach(x => console.log(`\x1b[32m[Minecraft]\x1b[0m ${x}`))
        })
        child.stderr.on('data', (data) => {
            if(!globalThis.rcDevtoolsOpen) return
            data.trim().split('\n').forEach(x => console.log(`\x1b[31m[Minecraft]\x1b[0m ${x}`))
        })
        child.on('close', (code, signal) => {
            logger.info('Exited with code', code)
            fs.remove(tempNativePath, (err) => {
                if(err){
                    logger.warn('Error while deleting temp dir', err)
                } else {
                    logger.info('Temp dir deleted successfully.')
                }
            })
        })

        return child
    }

    /**
     * Get the platform specific classpath separator. On windows, this is a semicolon.
     * On Unix, this is a colon.
     * 
     * @returns {string} The classpath separator for the current operating system.
     */
    static getClasspathSeparator() {
        return process.platform === 'win32' ? ';' : ':'
    }

    /**
     * Determine if an optional mod is enabled from its configuration value. If the
     * configuration value is null, the required object will be used to
     * determine if it is enabled.
     * 
     * A mod is enabled if:
     *   * The configuration is not null and one of the following:
     *     * The configuration is a boolean and true.
     *     * The configuration is an object and its 'value' property is true.
     *   * The configuration is null and one of the following:
     *     * The required object is null.
     *     * The required object's 'def' property is null or true.
     * 
     * @param {Object | boolean} modCfg The mod configuration object.
     * @param {Object} required Optional. The required object from the mod's distro declaration.
     * @returns {boolean} True if the mod is enabled, false otherwise.
     */
    static isModEnabled(modCfg, required = null){
        return modCfg != null ? ((typeof modCfg === 'boolean' && modCfg) || (typeof modCfg === 'object' && (typeof modCfg.value !== 'undefined' ? modCfg.value : true))) : required != null ? required.def : true
    }

    /**
     * Function which performs a preliminary scan of the top level
     * mods. If liteloader is present here, we setup the special liteloader
     * launch options. Note that liteloader is only allowed as a top level
     * mod. It must not be declared as a submodule.
     */
    setupLiteLoader(){
        for(let ll of this.server.modules){
            if(ll.rawModule.type === Type.LiteLoader){
                if(!ll.getRequired().value){
                    const modCfg = ConfigManager.getModConfiguration(this.server.rawServer.id).mods
                    if(ProcessBuilder.isModEnabled(modCfg[ll.getVersionlessMavenIdentifier()], ll.getRequired())){
                        if(fs.existsSync(ll.getPath())){
                            this.usingLiteLoader = true
                            this.llPath = ll.getPath()
                        }
                    }
                } else {
                    if(fs.existsSync(ll.getPath())){
                        this.usingLiteLoader = true
                        this.llPath = ll.getPath()
                    }
                }
            }
        }
    }

    /**
     * Resolve an array of all enabled mods. These mods will be constructed into
     * a mod list format and enabled at launch.
     * 
     * @param {Object} modCfg The mod configuration object.
     * @param {Array.<Object>} mdls An array of modules to parse.
     * @returns {{fMods: Array.<Object>, lMods: Array.<Object>}} An object which contains
     * a list of enabled forge mods and litemods.
     */
    resolveModConfiguration(modCfg, mdls){
        let fMods = []
        let lMods = []

        for(let mdl of mdls){
            const type = mdl.rawModule.type
            if(type === Type.ForgeMod || type === Type.LiteMod || type === Type.LiteLoader || type === Type.FabricMod){
                const o = !mdl.getRequired().value
                const e = ProcessBuilder.isModEnabled(modCfg[mdl.getVersionlessMavenIdentifier()], mdl.getRequired())
                if(!o || (o && e)){
                    if(mdl.subModules.length > 0){
                        const v = this.resolveModConfiguration(modCfg[mdl.getVersionlessMavenIdentifier()].mods, mdl.subModules)
                        fMods = fMods.concat(v.fMods)
                        lMods = lMods.concat(v.lMods)
                        if(type === Type.LiteLoader){
                            continue
                        }
                    }
                    if(type === Type.ForgeMod || type === Type.FabricMod){
                        fMods.push(mdl)
                    } else {
                        lMods.push(mdl)
                    }
                }
            }
        }

        return {
            fMods,
            lMods
        }
    }

    _lteMinorVersion(version) {
        return Number(this.modManifest.id.split('-')[0].split('.')[1]) <= Number(version)
    }

    /**
     * Test to see if this version of forge requires the absolute: prefix
     * on the modListFile repository field.
     */
    _requiresAbsolute(){
        try {
            if(this._lteMinorVersion(9)) {
                return false
            }
            const ver = this.modManifest.id.split('-')[2]
            const pts = ver.split('.')
            const min = [14, 23, 3, 2655]
            for(let i=0; i<pts.length; i++){
                const parsed = Number.parseInt(pts[i])
                if(parsed < min[i]){
                    return false
                } else if(parsed > min[i]){
                    return true
                }
            }
        } catch (err) {
            // We know old forge versions follow this format.
            // Error must be caused by newer version.
        }
        
        // Equal or errored
        return true
    }

    /**
     * Construct a mod list json object.
     * 
     * @param {'forge' | 'liteloader'} type The mod list type to construct.
     * @param {Array.<Object>} mods An array of mods to add to the mod list.
     * @param {boolean} save Optional. Whether or not we should save the mod list file.
     */
    constructJSONModList(type, mods, save = false){
        const modList = {
            repositoryRoot: ((type === 'forge' && this._requiresAbsolute()) ? 'absolute:' : '') + path.join(this.commonDir, 'modstore')
        }

        const ids = []
        if(type === 'forge'){
            for(let mod of mods){
                ids.push(mod.getExtensionlessMavenIdentifier())
            }
        } else {
            for(let mod of mods){
                ids.push(mod.getMavenIdentifier())
            }
        }
        modList.modRef = ids
        
        if(save){
            const json = JSON.stringify(modList, null, 4)
            fs.writeFileSync(type === 'forge' ? this.fmlDir : this.llDir, json, 'UTF-8')
        }

        return modList
    }

    // /**
    //  * Construct the mod argument list for forge 1.13
    //  * 
    //  * @param {Array.<Object>} mods An array of mods to add to the mod list.
    //  */
    // constructModArguments(mods){
    //     const argStr = mods.map(mod => {
    //         return mod.getExtensionlessMavenIdentifier()
    //     }).join(',')

    //     if(argStr){
    //         return [
    //             '--fml.mavenRoots',
    //             path.join('..', '..', 'common', 'modstore'),
    //             '--fml.mods',
    //             argStr
    //         ]
    //     } else {
    //         return []
    //     }
        
    // }

    /**
     * Construct the mod argument list for forge 1.13 and Fabric
     * 
     * @param {Array.<Object>} mods An array of mods to add to the mod list.
     */
    constructModList(mods) {
        const writeBuffer = mods.map(mod => {
            return this.usingFabricLoader ? mod.getPath() : mod.getExtensionlessMavenIdentifier()
        }).join('\n')

        if(writeBuffer) {
            fs.writeFileSync(this.forgeModListFile, writeBuffer, 'UTF-8')
            return this.usingFabricLoader ? [
                '--fabric.addMods',
                `@${this.forgeModListFile}`
            ] : [
                '--fml.mavenRoots',
                path.join('..', '..', 'common', 'modstore'),
                '--fml.modLists',
                this.forgeModListFile
            ]
        } else {
            return []
        }

    }

    _processAutoConnectArg(args){
        if(ConfigManager.getAutoConnect() && this.server.rawServer.autoconnect){
            if(mcVersionAtLeast('1.20', this.server.rawServer.minecraftVersion)){
                args.push('--quickPlayMultiplayer')
                args.push(`${this.server.hostname}:${this.server.port}`)
            } else {
                args.push('--server')
                args.push(this.server.hostname)
                args.push('--port')
                args.push(this.server.port)
            }
        }
    }

    /**
     * Construct the argument array that will be passed to the JVM process.
     * 
     * @param {Array.<Object>} mods An array of enabled mods which will be launched with this process.
     * @param {string} tempNativePath The path to store the native libraries.
     * @returns {Array.<string>} An array containing the full JVM arguments for this process.
     */
    constructJVMArguments(mods, tempNativePath){
        if(mcVersionAtLeast('1.13', this.server.rawServer.minecraftVersion)){
            return this._constructJVMArguments113(mods, tempNativePath)
        } else {
            return this._constructJVMArguments112(mods, tempNativePath)
        }
    }

    /**
     * Construct the argument array that will be passed to the JVM process.
     * This function is for 1.12 and below.
     * 
     * @param {Array.<Object>} mods An array of enabled mods which will be launched with this process.
     * @param {string} tempNativePath The path to store the native libraries.
     * @returns {Array.<string>} An array containing the full JVM arguments for this process.
     */
    _constructJVMArguments112(mods, tempNativePath){

        let args = []

        // Classpath Argument
        args.push('-cp')
        args.push(this.classpathArg(mods, tempNativePath).join(ProcessBuilder.getClasspathSeparator()))

        // Java Arguments
        if(process.platform === 'darwin'){
            args.push('-Xdock:name=Root Client')
            args.push('-Xdock:icon=' + path.join(__dirname, '..', 'images', 'minecraft.icns'))
        }
        args.push('-Xmx' + ConfigManager.getMaxRAM(this.server.rawServer.id))
        args.push('-Xms' + ConfigManager.getMinRAM(this.server.rawServer.id))
        args = args.concat(ConfigManager.getJVMOptions(this.server.rawServer.id))
        args.push('-Djava.library.path=' + tempNativePath)

        // Main Java Class
        args.push(this.modManifest.mainClass)

        // Forge Arguments
        args = args.concat(this._resolveForgeArgs())

        return args
    }

    /**
     * Construct the argument array that will be passed to the JVM process.
     * This function is for 1.13+
     * 
     * Note: Required Libs https://github.com/MinecraftForge/MinecraftForge/blob/af98088d04186452cb364280340124dfd4766a5c/src/fmllauncher/java/net/minecraftforge/fml/loading/LibraryFinder.java#L82
     * 
     * @param {Array.<Object>} mods An array of enabled mods which will be launched with this process.
     * @param {string} tempNativePath The path to store the native libraries.
     * @returns {Array.<string>} An array containing the full JVM arguments for this process.
     */
    _constructJVMArguments113(mods, tempNativePath){

        const argDiscovery = /\${*(.*)}/

        // JVM Arguments First
        let args = this.vanillaManifest.arguments.jvm

        // Debug securejarhandler
        // args.push('-Dbsl.debug=true')

        if(this.modManifest.arguments.jvm != null) {
            for(const argStr of this.modManifest.arguments.jvm) {
                args.push(argStr
                    .replaceAll('${library_directory}', this.libPath)
                    .replaceAll('${classpath_separator}', ProcessBuilder.getClasspathSeparator())
                    .replaceAll('${version_name}', this.modManifest.id)
                )
            }
        }


        // Java Arguments
        if(process.platform === 'darwin'){
            args.push('-Xdock:name=Root Client')
            args.push('-Xdock:icon=' + path.join(__dirname, '..', 'images', 'minecraft.icns'))
        }
        args.push('-Xmx' + ConfigManager.getMaxRAM(this.server.rawServer.id))
        args.push('-Xms' + ConfigManager.getMinRAM(this.server.rawServer.id))
        args = args.concat(ConfigManager.getJVMOptions(this.server.rawServer.id))

        // Main Java Class
        args.push(this.modManifest.mainClass)

        // Vanilla Arguments
        args = args.concat(this.vanillaManifest.arguments.game)

        for(let i=0; i<args.length; i++){
            if(typeof args[i] === 'object' && args[i].rules != null){
                
                let checksum = 0
                for(let rule of args[i].rules){
                    if(rule.os != null){
                        if(rule.os.name === getMojangOS()
                            && (rule.os.version == null || new RegExp(rule.os.version).test(os.release))){
                            if(rule.action === 'allow'){
                                checksum++
                            }
                        } else {
                            if(rule.action === 'disallow'){
                                checksum++
                            }
                        }
                    } else if(rule.features != null){
                        // We don't have many 'features' in the index at the moment.
                        // This should be fine for a while.
                        if(rule.features.has_custom_resolution != null && rule.features.has_custom_resolution === true){
                            if(ConfigManager.getFullscreen()){
                                args[i].value = [
                                    '--fullscreen',
                                    'true'
                                ]
                            }
                            checksum++
                        }
                    }
                }

                // TODO splice not push
                if(checksum === args[i].rules.length){
                    if(typeof args[i].value === 'string'){
                        args[i] = args[i].value
                    } else if(typeof args[i].value === 'object'){
                        //args = args.concat(args[i].value)
                        args.splice(i, 1, ...args[i].value)
                    }

                    // Decrement i to reprocess the resolved value
                    i--
                } else {
                    args[i] = null
                }

            } else if(typeof args[i] === 'string'){
                if(argDiscovery.test(args[i])){
                    const identifier = args[i].match(argDiscovery)[1]
                    let val = null
                    switch(identifier){
                        case 'auth_player_name':
                            val = this.authUser.displayName.trim()
                            break
                        case 'version_name':
                            //val = vanillaManifest.id
                            val = this.server.rawServer.id
                            break
                        case 'game_directory':
                            val = this.gameDir
                            break
                        case 'assets_root':
                            val = path.join(this.commonDir, 'assets')
                            break
                        case 'assets_index_name':
                            val = this.vanillaManifest.assets
                            break
                        case 'auth_uuid':
                            val = this.authUser.uuid.trim()
                            break
                        case 'auth_access_token':
                            val = this.authUser.accessToken
                            break
                        case 'user_type':
                            val = this.authUser.type === 'microsoft' ? 'msa' : 'mojang'
                            break
                        case 'version_type':
                            val = this.vanillaManifest.type
                            break
                        case 'resolution_width':
                            val = ConfigManager.getGameWidth()
                            break
                        case 'resolution_height':
                            val = ConfigManager.getGameHeight()
                            break
                        case 'natives_directory':
                            val = args[i].replace(argDiscovery, tempNativePath)
                            break
                        case 'launcher_name':
                            val = args[i].replace(argDiscovery, 'Root-Client')
                            break
                        case 'launcher_version':
                            val = args[i].replace(argDiscovery, this.launcherVersion)
                            break
                        case 'classpath':
                            val = this.classpathArg(mods, tempNativePath).join(ProcessBuilder.getClasspathSeparator())
                            break
                    }
                    if(val != null){
                        args[i] = val
                    }
                }
            }
        }

        // Autoconnect
        this._processAutoConnectArg(args)
        

        // Forge Specific Arguments
        args = args.concat(this.modManifest.arguments.game)

        // Filter null values
        args = args.filter(arg => {
            return arg != null
        })

        return args
    }

    /**
     * Resolve the arguments required by forge.
     * 
     * @returns {Array.<string>} An array containing the arguments required by forge.
     */
    _resolveForgeArgs(){
        const mcArgs = this.modManifest.minecraftArguments.split(' ')
        const argDiscovery = /\${*(.*)}/

        // Replace the declared variables with their proper values.
        for(let i=0; i<mcArgs.length; ++i){
            if(argDiscovery.test(mcArgs[i])){
                const identifier = mcArgs[i].match(argDiscovery)[1]
                let val = null
                switch(identifier){
                    case 'auth_player_name':
                        val = this.authUser.displayName.trim()
                        break
                    case 'version_name':
                        //val = vanillaManifest.id
                        val = this.server.rawServer.id
                        break
                    case 'game_directory':
                        val = this.gameDir
                        break
                    case 'assets_root':
                        val = path.join(this.commonDir, 'assets')
                        break
                    case 'assets_index_name':
                        val = this.vanillaManifest.assets
                        break
                    case 'auth_uuid':
                        val = this.authUser.uuid.trim()
                        break
                    case 'auth_access_token':
                        val = this.authUser.accessToken
                        break
                    case 'user_type':
                        val = this.authUser.type === 'microsoft' ? 'msa' : 'mojang'
                        break
                    case 'user_properties': // 1.8.9 and below.
                        val = '{}'
                        break
                    case 'version_type':
                        val = this.vanillaManifest.type
                        break
                }
                if(val != null){
                    mcArgs[i] = val
                }
            }
        }

        // Autoconnect to the selected server.
        this._processAutoConnectArg(mcArgs)

        // Prepare game resolution
        if(ConfigManager.getFullscreen()){
            mcArgs.push('--fullscreen')
            mcArgs.push(true)
        } else {
            mcArgs.push('--width')
            mcArgs.push(ConfigManager.getGameWidth())
            mcArgs.push('--height')
            mcArgs.push(ConfigManager.getGameHeight())
        }
        
        // Mod List File Argument
        mcArgs.push('--modListFile')
        if(this._lteMinorVersion(9)) {
            mcArgs.push(path.basename(this.fmlDir))
        } else {
            mcArgs.push('absolute:' + this.fmlDir)
        }
        

        // LiteLoader
        if(this.usingLiteLoader){
            mcArgs.push('--modRepo')
            mcArgs.push(this.llDir)

            // Set first arg to liteloader tweak class
            mcArgs.unshift('com.mumfrey.liteloader.launch.LiteLoaderTweaker')
            mcArgs.unshift('--tweakClass')
        }

        return mcArgs
    }

    /**
     * Ensure that the classpath entries all point to jar files.
     * 
     * @param {Array.<String>} list Array of classpath entries.
     */
    _processClassPathList(list) {

        const ext = '.jar'
        const extLen = ext.length
        for(let i=0; i<list.length; i++) {
            const extIndex = list[i].indexOf(ext)
            if(extIndex > -1 && extIndex  !== list[i].length - extLen) {
                list[i] = list[i].substring(0, extIndex + extLen)
            }
        }

    }

    /**
     * Resolve the full classpath argument list for this process. This method will resolve all Mojang-declared
     * libraries as well as the libraries declared by the server. Since mods are permitted to declare libraries,
     * this method requires all enabled mods as an input
     * 
     * @param {Array.<Object>} mods An array of enabled mods which will be launched with this process.
     * @param {string} tempNativePath The path to store the native libraries.
     * @returns {Array.<string>} An array containing the paths of each library required by this process.
     */
    classpathArg(mods, tempNativePath){
        let cpArgs = []

        if(!mcVersionAtLeast('1.17', this.server.rawServer.minecraftVersion) || this.usingFabricLoader) {
            // Add the version.jar to the classpath.
            // Must not be added to the classpath for Forge 1.17+.
            const version = this.vanillaManifest.id
            cpArgs.push(path.join(this.commonDir, 'versions', version, version + '.jar'))
        }
        

        if(this.usingLiteLoader){
            cpArgs.push(this.llPath)
        }

        // Resolve the Mojang declared libraries.
        const mojangLibs = this._resolveMojangLibraries(tempNativePath)

        // Resolve the server declared libraries.
        const servLibs = this._resolveServerLibraries(mods)


        const neoforgeLibs = {}
if(this.modManifest.libraries) {
    for(const lib of this.modManifest.libraries) {
        if(lib.downloads && lib.downloads.artifact) {
            const libPath = path.join(this.libPath, lib.downloads.artifact.path)
            const versionIndependentId = lib.name.substring(0, lib.name.lastIndexOf(':'))
            neoforgeLibs[versionIndependentId] = libPath
        }
    }
}
const finalLibs = {...mojangLibs, ...neoforgeLibs, ...servLibs}
        // Merge libraries, server libs with the same
        // maven identifier will override the mojang ones.
        // Ex. 1.7.10 forge overrides mojang's guava with newer version.
        cpArgs = cpArgs.concat(Object.values(finalLibs))

        this._processClassPathList(cpArgs)

        return cpArgs
    }

    /**
     * Resolve the libraries defined by Mojang's version data. This method will also extract
     * native libraries and point to the correct location for its classpath.
     * 
     * TODO - clean up function
     * 
     * @param {string} tempNativePath The path to store the native libraries.
     * @returns {{[id: string]: string}} An object containing the paths of each library mojang declares.
     */
    _resolveMojangLibraries(tempNativePath){
        const nativesRegex = /.+:natives-([^-]+)(?:-(.+))?/
        const libs = {}

        const libArr = this.vanillaManifest.libraries
        fs.ensureDirSync(tempNativePath)
        for(let i=0; i<libArr.length; i++){
            const lib = libArr[i]
            if(isLibraryCompatible(lib.rules, lib.natives)){

                // Pre-1.19 has a natives object.
                if(lib.natives != null) {
                    // Extract the native library.
                    const exclusionArr = lib.extract != null ? lib.extract.exclude : ['META-INF/']
                    const artifact = lib.downloads.classifiers[lib.natives[getMojangOS()].replace('${arch}', process.arch.replace('x', ''))]

                    // Location of native zip.
                    const to = path.join(this.libPath, artifact.path)

                    let zip = new AdmZip(to)
                    let zipEntries = zip.getEntries()

                    // Unzip the native zip.
                    for(let i=0; i<zipEntries.length; i++){
                        const fileName = zipEntries[i].entryName

                        let shouldExclude = false

                        // Exclude noted files.
                        exclusionArr.forEach(function(exclusion){
                            if(fileName.indexOf(exclusion) > -1){
                                shouldExclude = true
                            }
                        })

                        // Extract the file.
                        if(!shouldExclude){
                            fs.writeFile(path.join(tempNativePath, fileName), zipEntries[i].getData(), (err) => {
                                if(err){
                                    logger.error('Error while extracting native library:', err)
                                }
                            })
                        }

                    }
                }
                // 1.19+ logic
                else if(lib.name.includes('natives-')) {

                    const regexTest = nativesRegex.exec(lib.name)
                    // const os = regexTest[1]
                    const arch = regexTest[2] ?? 'x64'

                    if(arch != process.arch) {
                        continue
                    }

                    // Extract the native library.
                    const exclusionArr = lib.extract != null ? lib.extract.exclude : ['META-INF/', '.git', '.sha1']
                    const artifact = lib.downloads.artifact

                    // Location of native zip.
                    const to = path.join(this.libPath, artifact.path)

                    let zip = new AdmZip(to)
                    let zipEntries = zip.getEntries()

                    // Unzip the native zip.
                    for(let i=0; i<zipEntries.length; i++){
                        if(zipEntries[i].isDirectory) {
                            continue
                        }

                        const fileName = zipEntries[i].entryName

                        let shouldExclude = false

                        // Exclude noted files.
                        exclusionArr.forEach(function(exclusion){
                            if(fileName.indexOf(exclusion) > -1){
                                shouldExclude = true
                            }
                        })

                        const extractName = fileName.includes('/') ? fileName.substring(fileName.lastIndexOf('/')) : fileName

                        // Extract the file.
                        if(!shouldExclude){
                            fs.writeFile(path.join(tempNativePath, extractName), zipEntries[i].getData(), (err) => {
                                if(err){
                                    logger.error('Error while extracting native library:', err)
                                }
                            })
                        }

                    }
                }
                // No natives
                else {
                    const dlInfo = lib.downloads
                    const artifact = dlInfo.artifact
                    const to = path.join(this.libPath, artifact.path)
                    const versionIndependentId = lib.name.substring(0, lib.name.lastIndexOf(':'))
                    libs[versionIndependentId] = to
                }
            }
        }

        return libs
    }

    /**
     * Resolve the libraries declared by this server in order to add them to the classpath.
     * This method will also check each enabled mod for libraries, as mods are permitted to
     * declare libraries.
     * 
     * @param {Array.<Object>} mods An array of enabled mods which will be launched with this process.
     * @returns {{[id: string]: string}} An object containing the paths of each library this server requires.
     */
    _resolveServerLibraries(mods){
        const mdls = this.server.modules
        let libs = {}

        // Locate Forge/Fabric/Libraries
        for(let mdl of mdls){
            const type = mdl.rawModule.type
            if(type === Type.ForgeHosted || type === Type.Fabric || type === Type.Library || type === 'NeoForge'){
                libs[mdl.getVersionlessMavenIdentifier()] = mdl.getPath()
                if(mdl.subModules.length > 0){
                    const res = this._resolveModuleLibraries(mdl)
                    libs = {...libs, ...res}
                }
            }
        }

        //Check for any libraries in our mod list.
        for(let i=0; i<mods.length; i++){
            if(mods.sub_modules != null){
                const res = this._resolveModuleLibraries(mods[i])
                libs = {...libs, ...res}
            }
        }

        return libs
    }

    /**
     * Recursively resolve the path of each library required by this module.
     * 
     * @param {Object} mdl A module object from the server distro index.
     * @returns {{[id: string]: string}} An object containing the paths of each library this module requires.
     */
    _resolveModuleLibraries(mdl){
        if(!mdl.subModules.length > 0){
            return {}
        }
        let libs = {}
        for(let sm of mdl.subModules){
            if(sm.rawModule.type === Type.Library){

                if(sm.rawModule.classpath ?? true) {
                    libs[sm.getVersionlessMavenIdentifier()] = sm.getPath()
                }
            }
            // If this module has submodules, we need to resolve the libraries for those.
            // To avoid unnecessary recursive calls, base case is checked here.
            if(mdl.subModules.length > 0){
                const res = this._resolveModuleLibraries(sm)
                libs = {...libs, ...res}
            }
        }
        return libs
    }

}

module.exports = ProcessBuilder