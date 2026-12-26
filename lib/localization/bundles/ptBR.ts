import type { CodevalancheLocaleBundle } from "../codevalancheLocaleBundleContract.ts"
import { CODEVALANCHE_SETTINGS_MESSAGES_PT_BR } from "./ptBRSettings.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_PT_BR } from "./ptBRStudio.ts"

/** Português do Brasil. Recursos estáticos para todas as mensagens do inventário em inglês 2.0.0. */
export const CODEVALANCHE_LOCALE_BUNDLE_PT_BR: CodevalancheLocaleBundle = {
  locale: "pt-BR",
  version: "2.0.3",
  provenance:
    "Criado de acordo com a interface do Codevalanche, com todos os recursos em português do Brasil, incluindo Configurações.",
  messages: {
    "browserRemote.pcSettingUnavailable": "Abra as configurações no PC. Esta configuração só está disponível no PC. [CV-BROWSER-001]",
    "browserRemote.configError": "Recarregue esta página. Não foi possível carregar as configurações de conexão do navegador. [CV-BROWSER-002]",
    "browserRemote.configReading": "Lendo a configuração do navegador…",
    "browserRemote.configRequired": "Peça à pessoa que gerencia esta página para concluir a configuração. O acesso pelo navegador não está configurado. [CV-BROWSER-003]",
    "browserRemote.openingStudio": "Abrindo o Codevalanche…",
    "browserRemote.openingSettings": "Abrindo as configurações…",
    "browserRemote.pairThisBrowser": "Parear este navegador",
    "browserRemote.pairingData": "Dados de pareamento do PC",
    "browserRemote.pairingApprove": "Aprove este navegador pelo processo de pareamento existente no PC.",
    "browserRemote.pairingFailed": "Obtenha novos dados de pareamento no PC e tente novamente. O pareamento falhou. [CV-BROWSER-004]",
    "browserRemote.pairBrowser": "Parear navegador",
    "browserRemote.deviceLabel": "Navegador Chrome",
    "browserRemote.connection": "Conexão",
    "browserRemote.connected": "Conectado",
    "browserRemote.reconnecting": "Reconectando",
    "browserRemote.connecting": "Conectando",
    "browserRemote.revoked": "Acesso revogado",
    "browserRemote.unavailable": "Conexão indisponível",
    "browserRemote.disconnected": "Desconectado",
    "browserRemote.pcIdentityUnavailable": "Identidade do PC indisponível",
    "browserRemote.revokedHelp": "Pareie o navegador novamente no PC. O acesso deste navegador foi removido. [CV-BROWSER-005]",
    "browserRemote.pairingIncomplete": "Escolha Parear este navegador para começar novamente. O pareamento não foi concluído. [CV-BROWSER-006]",
    "browserRemote.noSavedPairing": "Pareie o navegador com o PC. Este navegador não tem um pareamento salvo. [CV-BROWSER-007]",
    "browserRemote.connectFailed": "Verifique se o Codevalanche está aberto no PC e se os dois dispositivos estão online, depois tente novamente. Não foi possível conectar ao PC. [CV-BROWSER-008]",
    "browserRemote.revokeFailed": "Verifique a conexão com o PC e tente novamente. Não foi possível remover o acesso deste navegador. [CV-BROWSER-009]",
    "browserRemote.disconnect": "Desconectar",
    "browserRemote.connect": "Conectar",
    "browserRemote.revokeThisBrowser": "Revogar acesso do navegador",
    "browserRemote.revokeHelp": "Este navegador precisará de um novo pareamento aprovado no PC.",
    "browserRemote.revokeAccess": "Revogar acesso",
    "browserRemote.browserConnection": "Conexão do navegador",
    "browserRemote.connectedToPc": "Conectado ao PC.",
    "browserRemote.readingStudio": "Lendo o Codevalanche do PC…",
    "browserRemote.accessRevoked": "Pareie o navegador novamente no PC. O acesso deste navegador foi removido. [CV-BROWSER-010]",
    "browserRemote.pcUnavailable": "Abra o Codevalanche no PC, verifique se os dois dispositivos estão online e conecte novamente. A conexão com o PC está indisponível. [CV-BROWSER-011]",
    "browserRemote.closeConnection": "Fechar conexão",
    "browserRemote.retryPcRead": "Tentar ler o PC novamente",
    "browserRemote.forgetPc": "Esquecer este PC",
    "browserRemote.forgetPcFailed": "Verifique qual PC está conectado e tente novamente. Não foi possível esquecer este PC. [CV-BROWSER-012]",
    "browserRemote.forgetPcConfirm": "Esquecer este PC?",
    "browserRemote.forgetPcHelp": "Remove o pareamento e os rascunhos locais deste navegador. O PC continua conectado à sua conta.",
    "browserRemote.thisBrowser": "Este navegador",
    "browserRemote.pcName": "PC: {pcName}",
    "browserRemote.composerUnavailable": "Verifique a conexão com o PC e abra as configurações novamente. As preferências de mensagens do PC estão indisponíveis. [CV-BROWSER-013]",
    "browserRemote.viewerPreferencesSaveFailed": "Verifique as permissões de dados deste site e o espaço livre nas configurações do navegador, depois tente novamente. Não foi possível salvar as preferências do navegador. [CV-BROWSER-015]",
    "browserRemote.viewerPreferencesReadFailed": "Verifique as permissões de dados deste site nas configurações do navegador e recarregue a página. Não foi possível ler as preferências do navegador. [CV-BROWSER-014]",
    "browserRemote.modelUnavailable": "Preferências dos modelos do PC indisponíveis",

    "common.close": "Fechar",
    "common.clearSearch": "Limpar pesquisa",
    ...CODEVALANCHE_SETTINGS_MESSAGES_PT_BR,
    ...CODEVALANCHE_STUDIO_MESSAGES_PT_BR,
    "common.reset": "Redefinir",
    "common.tryAgain": "Tentar novamente",

    "settings.languageAndTime.title": "Idioma e horário",
    "settings.languageAndTime.unavailable":
      "O Codevalanche não conseguiu abrir o armazenamento seguro das configurações, então estas opções ainda não podem ser salvas.",

    "settings.language.label": "Idioma da interface",
    "settings.language.option.system": "Idioma do sistema",

    "settings.language.resolved.systemExact": "Idioma do sistema: {language}.",
    "settings.language.resolved.systemRegional":
      "Idioma do sistema: {language} — usando {resolved}.",
    "settings.language.resolved.systemUnsupported":
      "Idioma do sistema: {language} — usando {resolved}.",
    "settings.language.resolved.explicit": "{language} está totalmente traduzido.",
    "settings.language.resolved.explicitFallback":
      "{language} ainda não foi traduzido, então o Codevalanche está exibindo {fallback}.",

    "settings.timeFormat.label": "Formato de hora",
    "settings.timeFormat.option.system": "Padrão do sistema",
    "settings.timeFormat.option.12h": "12 horas",
    "settings.timeFormat.option.24h": "24 horas",
    "settings.timeFormat.preview": "Exemplo: {example}",

    "time.relative.now": "Agora mesmo",
    "time.relative.minutesAgo": {
      one: "Há {count} minuto",
      other: "Há {count} minutos",
    },
    "time.relative.hoursAgo": {
      one: "Há {count} hora",
      other: "Há {count} horas",
    },
    "time.relative.daysAgo": {
      one: "Há {count} dia",
      other: "Há {count} dias",
    },

    "settings.archive.autoArchive.label": "Arquivamento automático",
    "settings.archive.autoArchive.description":
      "Arquiva após o número de dias escolhido sem mensagens, execuções ou resultados salvos. Ler uma conversa não reinicia a contagem.",
    "settings.archive.after.label": "Arquivar após",
    "settings.archive.after.option.days": {
      one: "{count} dia",
      other: "{count} dias",
    },
    "settings.archive.after.option.custom": "Personalizado",
    "settings.archive.custom.label": "Dias de inatividade",
    "settings.archive.custom.error.empty": "Informe um número de dias.",
    "settings.archive.custom.error.notWholeDays": "Informe um número inteiro de dias, sem casas decimais.",
    "settings.archive.custom.error.outOfRange": "Escolha entre {min} e {max} dias.",
    "settings.archive.autoArchive.saveFailed": "O Codevalanche não conseguiu salvar a configuração de arquivamento automático.",

    "archive.confirm.title": "Começar a arquivar agora?",
    "archive.confirm.count": {
      one: "{count} conversa está qualificada agora.",
      other: "{count} conversas estão qualificadas agora.",
    },
    "archive.confirm.threshold": {
      one: "Cada uma está sem atividade salva há pelo menos {count} dia.",
      other: "Cada uma está sem atividade salva há pelo menos {count} dias.",
    },
    "archive.confirm.projects": {
      one: "Elas estão em {count} projeto.",
      other: "Elas estão distribuídas entre {count} projetos.",
    },
    "archive.confirm.nothingEligible": {
      one: "Nenhuma conversa está inativa há {count} dia, então nada será arquivado agora.",
      other: "Nenhuma conversa está inativa há {count} dias, então nada será arquivado agora.",
    },
    "archive.confirm.reversible":
      "Você pode desarquivar qualquer conversa em Conversas arquivadas. Nada é excluído e nenhum arquivo é movido.",
    "archive.confirm.confirm": "Arquivar",
    "archive.confirm.cancel": "Agora não",
    "archive.sweep.summary": {
      one: "{count} conversa inativa foi arquivada.",
      other: "{count} conversas inativas foram arquivadas.",
    },
    "archive.sweep.failures": {
      one: "{count} conversa mudou durante o processo e foi deixada como estava.",
      other: "{count} conversas mudaram durante o processo e foram deixadas como estavam.",
    },
    "archive.sweep.undo": "Desfazer",

    "archive.reason.autoInactive": {
      one: "Arquivada automaticamente após {count} dia de inatividade",
      other: "Arquivada automaticamente após {count} dias de inatividade",
    },
    "archive.reason.autoInactiveUnknownDays":
      "Arquivada automaticamente por inatividade. O limite usado na época não foi registrado.",
    "archive.reason.manual": "Arquivada por você",
    "archive.reason.unrecorded": "Arquivada antes de o Codevalanche registrar os motivos, então este motivo é desconhecido.",

    "archive.list.search.label": "Pesquisar conversas arquivadas",
    "archive.list.search.placeholder": "Título, projeto, texto ou arquivo",
    "archive.list.filter.label": "Projeto",
    "archive.list.filter.all": "Todos os projetos",
    "archive.list.sort.label": "Ordenar",
    "archive.list.sort.newest": "Mais recentes",
    "archive.list.sort.oldest": "Mais antigas",
    "archive.list.sort.title": "Título",
    "archive.list.group.projectless": "Tarefas sem projeto",
    "archive.list.group.count": {
      one: "{count} conversa",
      other: "{count} conversas",
    },
    "archive.list.group.collapse": "Recolher ou expandir {group}",
    "archive.list.row.projectUnavailable": "Projeto indisponível",
    "archive.list.row.createdAt": "Criada em {time}",
    "archive.list.row.archivedAt": "Arquivada {time}",
    "archive.list.row.lastChangedAt": "Última alteração {time}",
    "archive.list.empty": "Nenhuma conversa está arquivada.",
    "archive.list.emptySearch": "Nenhuma conversa arquivada corresponde à pesquisa.",
    "archive.list.selected": {
      one: "{count} selecionada",
      other: "{count} selecionadas",
    },
    "archive.list.unarchiveSelected": "Desarquivar selecionadas",
    "archive.list.unarchive": "Desarquivar",
    "archive.list.unarchiving": "Restaurando…",
    "archive.list.refused": {
      one: "{count} conversa não pôde ser restaurada porque o projeto não foi encontrado.",
      other: "{count} conversas não puderam ser restauradas porque os projetos não foram encontrados.",
    },
    "archive.list.loadFailed": "O Codevalanche não conseguiu ler as conversas arquivadas.",
    "archive.list.partialLoad": {
      one: "{count} projeto não pôde ser lido. Todo o restante está listado abaixo.",
      other: "{count} projetos não puderam ser lidos. Todo o restante está listado abaixo.",
    },
    "archive.list.loading": "Lendo as conversas arquivadas…",

    "settings.updates.automaticDownload.label": "Atualizar automaticamente",
    "settings.updates.automaticDownload.descriptionOneClick":
      "Baixa em segundo plano as atualizações verificadas do Codevalanche. A atualização pronta só é instalada quando você reinicia o Codevalanche pelo aviso de atualização.",
    "settings.updates.delivery.unavailable": "A entrega automática de atualizações não está disponível nesta versão.",
    "settings.updates.delivery.checking": "Verificando a entrega automática de atualizações…",
    "settings.updates.delivery.failed": "O Codevalanche não conseguiu verificar a entrega automática de atualizações.",

    "language.name.ar": "Árabe (padrão moderno)",
    "language.name.de": "Alemão",
    "language.name.en": "Inglês",
    "language.name.es": "Espanhol",
    "language.name.fr": "Francês",
    "language.name.hi": "Hindi",
    "language.name.id": "Indonésio",
    "language.name.it": "Italiano",
    "language.name.ja": "Japonês",
    "language.name.ko": "Coreano",
    "language.name.pt-BR": "Português (Brasil)",
    "language.name.ro": "Romeno",
    "language.name.ru": "Russo",
    "language.name.ta": "Tâmil",
    "language.name.tr": "Turco",
    "language.name.vi": "Vietnamita",
    "language.name.zh-Hans": "Chinês (simplificado)",
    "language.name.zh-Hant": "Chinês (tradicional)",
  },
}
