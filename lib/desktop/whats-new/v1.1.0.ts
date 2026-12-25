import type { CodevalancheDesktopWhatsNewNotes } from "../codevalancheDesktopWhatsNew.ts"

/**
 * What 1.1.0 brings to someone updating from 1.0.1, in every UI language.
 * Benefit first, short, and only what really changed since 1.0.1. Each UI
 * name (Connections, Automatic, Public agent catalog, Coordinator mode,
 * Activity) is written as that language's own Settings and Studio name it.
 */
export const CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_0 = {
  version: "1.1.0",
  copy: {
    en: {
      headline: "More agents, one place to connect them",
      summary: "Connections in Settings, Automatic model choice and Coordinator mode for projects.",
      sections: [
        {
          title: "All your connections in one place",
          body: "Settings has a new Connections page where you add and check your agents, keys and cloud services.",
          detail: "Each connection keeps its own models and settings. If a connection cannot start a task, the message tells you to open Connections to fix it.",
        },
        {
          title: "Automatic model choice",
          body: "Choose Automatic and each agent uses the model it recommends, so you do not have to pick one every time.",
          detail: "You can still choose an exact model for any chat.",
        },
        {
          title: "More agents from the public catalog",
          body: "Add more agents from the Public agent catalog, right from Connections.",
          detail: "Before an install, Codevalanche tells you the program comes from a third-party publisher. It does not receive your keys.",
        },
        {
          title: "Coordinator mode for projects (experimental)",
          body: "One agent plans the project's work and hands parts of it to other agents and models, each in its own chat.",
          detail: "Questions and approvals reach you in the right chat, and you can pause or stop the whole project at any time. It works while this computer is on.",
        },
        {
          title: "Activity and fixes",
          body: "Activity shows what project agents do, as short cards.",
          detail: "A conversation in the sidebar stops spinning as soon as its task ends, even while you were in another chat.",
        },
      ],
    },
    ar: {
      headline: "وكلاء أكثر، ومكان واحد لربطهم",
      summary: "الاتصالات في الإعدادات، واختيار النموذج التلقائي، ووضع المنسق للمشاريع.",
      sections: [
        {
          title: "كل اتصالاتك في مكان واحد",
          body: "في الإعدادات صفحة جديدة باسم الاتصالات، تضيف فيها وكلاءك ومفاتيحك وخدماتك السحابية وتتحقق منها.",
          detail: "يحتفظ كل اتصال بنماذجه وإعداداته الخاصة. إذا تعذّر على اتصال بدء مهمة، تخبرك الرسالة بأن تفتح الاتصالات لإصلاحه.",
        },
        {
          title: "اختيار النموذج التلقائي",
          body: "اختر «تلقائي» ليستخدم كل وكيل النموذج الذي يوصي به، فلا تحتاج إلى الاختيار في كل مرة.",
          detail: "ما زال بإمكانك اختيار نموذج محدد لأي محادثة.",
        },
        {
          title: "وكلاء أكثر من الدليل العام",
          body: "أضف وكلاء آخرين من «دليل الوكلاء العام» مباشرة من الاتصالات.",
          detail: "قبل التثبيت، يخبرك ⁦Codevalanche⁩ بأن البرنامج من ناشر خارجي. ولا يحصل البرنامج على مفاتيحك.",
        },
        {
          title: "وضع المنسق للمشاريع (تجريبي)",
          body: "يخطط وكيل واحد لعمل المشروع ويوزّع أجزاءه على وكلاء ونماذج أخرى، كلٌّ في محادثته الخاصة.",
          detail: "تصلك الأسئلة والموافقات في المحادثة المناسبة، ويمكنك إيقاف المشروع كله مؤقتًا أو إيقافه في أي وقت. يعمل ما دام هذا الكمبيوتر قيد التشغيل.",
        },
        {
          title: "النشاط والإصلاحات",
          body: "تعرض لوحة النشاط ما يفعله وكلاء المشروع في بطاقات قصيرة.",
          detail: "تتوقف المحادثة في الشريط الجانبي عن الدوران فور انتهاء مهمتها، حتى لو كنت في محادثة أخرى.",
        },
      ],
    },
    de: {
      headline: "Mehr Agenten, ein Ort, um sie zu verbinden",
      summary: "Verbindungen in den Einstellungen, automatische Modellwahl und Koordinatormodus für Projekte.",
      sections: [
        {
          title: "Alle Verbindungen an einem Ort",
          body: "In den Einstellungen gibt es die neue Seite Verbindungen. Dort fügen Sie Ihre Agenten, Schlüssel und Cloud-Dienste hinzu und prüfen sie.",
          detail: "Jede Verbindung behält ihre eigenen Modelle und Einstellungen. Kann eine Verbindung keine Aufgabe starten, sagt Ihnen die Meldung, dass Sie das unter Verbindungen beheben können.",
        },
        {
          title: "Automatische Modellwahl",
          body: "Wählen Sie Automatisch, und jeder Agent nutzt das Modell, das er empfiehlt. So müssen Sie nicht jedes Mal eines aussuchen.",
          detail: "Sie können für jeden Chat weiterhin ein bestimmtes Modell wählen.",
        },
        {
          title: "Mehr Agenten aus dem öffentlichen Katalog",
          body: "Fügen Sie weitere Agenten aus dem Öffentlichen Agentenkatalog hinzu, direkt unter Verbindungen.",
          detail: "Vor der Installation weist Codevalanche Sie darauf hin, dass das Programm von einem Drittanbieter stammt. Es erhält Ihre Schlüssel nicht.",
        },
        {
          title: "Koordinatormodus für Projekte (experimentell)",
          body: "Ein Agent plant die Arbeit am Projekt und gibt Teile davon an andere Agenten und Modelle ab, jeweils in einem eigenen Chat.",
          detail: "Fragen und Freigaben erreichen Sie im passenden Chat, und Sie können das ganze Projekt jederzeit pausieren oder stoppen. Das funktioniert, solange dieser Computer eingeschaltet ist.",
        },
        {
          title: "Aktivität und Fehlerbehebungen",
          body: "Aktivität zeigt in kurzen Karten, was die Agenten eines Projekts tun.",
          detail: "Ein Gespräch in der Seitenleiste dreht sich nicht mehr weiter, sobald seine Aufgabe beendet ist, auch wenn Sie gerade in einem anderen Chat waren.",
        },
      ],
    },
    es: {
      headline: "Más agentes y un solo lugar para conectarlos",
      summary: "Conexiones en Ajustes, elección automática del modelo y modo coordinador para proyectos.",
      sections: [
        {
          title: "Todas tus conexiones en un solo lugar",
          body: "Ajustes tiene una nueva página, Conexiones, donde añades y compruebas tus agentes, claves y servicios en la nube.",
          detail: "Cada conexión conserva sus propios modelos y ajustes. Si una conexión no puede iniciar una tarea, el mensaje te indica que abras Conexiones para arreglarlo.",
        },
        {
          title: "Elección automática del modelo",
          body: "Elige Automático y cada agente usa el modelo que recomienda, así no tienes que escoger uno cada vez.",
          detail: "Sigues pudiendo elegir un modelo concreto para cualquier chat.",
        },
        {
          title: "Más agentes del catálogo público",
          body: "Añade más agentes desde el Catálogo público de agentes, directamente en Conexiones.",
          detail: "Antes de instalar, Codevalanche te avisa de que el programa viene de un editor externo. El programa no recibe tus claves.",
        },
        {
          title: "Modo coordinador para proyectos (experimental)",
          body: "Un agente planifica el trabajo del proyecto y reparte partes entre otros agentes y modelos, cada uno en su propio chat.",
          detail: "Las preguntas y aprobaciones te llegan en el chat adecuado, y puedes pausar o detener todo el proyecto en cualquier momento. Funciona mientras este ordenador esté encendido.",
        },
        {
          title: "Actividad y correcciones",
          body: "Actividad muestra, en tarjetas breves, lo que hacen los agentes del proyecto.",
          detail: "Una conversación de la barra lateral deja de girar en cuanto termina su tarea, aunque estuvieras en otro chat.",
        },
      ],
    },
    fr: {
      headline: "Plus d’agents, un seul endroit pour les connecter",
      summary: "Connexions dans les Paramètres, choix automatique du modèle et mode coordinateur pour les projets.",
      sections: [
        {
          title: "Toutes vos connexions au même endroit",
          body: "Les Paramètres ont une nouvelle page Connexions, où vous ajoutez et vérifiez vos agents, vos clés et vos services cloud.",
          detail: "Chaque connexion garde ses propres modèles et réglages. Si une connexion ne peut pas lancer une tâche, le message vous invite à ouvrir Connexions pour corriger le problème.",
        },
        {
          title: "Choix automatique du modèle",
          body: "Choisissez Automatique et chaque agent utilise le modèle qu’il recommande, sans que vous ayez à en choisir un à chaque fois.",
          detail: "Vous pouvez toujours choisir un modèle précis pour n’importe quelle conversation.",
        },
        {
          title: "Plus d’agents grâce au catalogue public",
          body: "Ajoutez d’autres agents depuis le Catalogue public des agents, directement dans Connexions.",
          detail: "Avant l’installation, Codevalanche vous indique que le programme vient d’un éditeur tiers. Il ne reçoit pas vos clés.",
        },
        {
          title: "Mode coordinateur pour les projets (expérimental)",
          body: "Un agent planifie le travail du projet et en confie des parties à d’autres agents et modèles, chacun dans sa propre conversation.",
          detail: "Les questions et les approbations vous parviennent dans la bonne conversation, et vous pouvez mettre en pause ou arrêter tout le projet à tout moment. Cela fonctionne tant que cet ordinateur est allumé.",
        },
        {
          title: "Activité et corrections",
          body: "Activité montre, sous forme de cartes courtes, ce que font les agents du projet.",
          detail: "Une conversation de la barre latérale arrête de tourner dès que sa tâche se termine, même si vous étiez dans une autre conversation.",
        },
      ],
    },
    hi: {
      headline: "ज़्यादा एजेंट, उन्हें जोड़ने की एक जगह",
      summary: "सेटिंग्स में कनेक्शन, स्वचालित मॉडल चुनाव और प्रोजेक्ट के लिए समन्वयक मोड।",
      sections: [
        {
          title: "आपके सभी कनेक्शन एक जगह",
          body: "सेटिंग्स में अब कनेक्शन नाम का नया पेज है, जहाँ आप अपने एजेंट, कुंजियाँ और क्लाउड सेवाएँ जोड़ते और जाँचते हैं।",
          detail: "हर कनेक्शन अपने मॉडल और सेटिंग्स अलग रखता है। अगर कोई कनेक्शन काम शुरू नहीं कर पाता, तो संदेश बताता है कि उसे ठीक करने के लिए कनेक्शन खोलें।",
        },
        {
          title: "स्वचालित मॉडल चुनाव",
          body: "स्वचालित चुनें, और हर एजेंट वही मॉडल इस्तेमाल करेगा जिसकी वह सलाह देता है, ताकि आपको हर बार मॉडल न चुनना पड़े।",
          detail: "आप अब भी किसी भी चैट के लिए कोई खास मॉडल चुन सकते हैं।",
        },
        {
          title: "सार्वजनिक सूची से और एजेंट",
          body: "कनेक्शन से ही, एजेंटों की सार्वजनिक सूची से और एजेंट जोड़ें।",
          detail: "इंस्टॉल करने से पहले Codevalanche बताता है कि प्रोग्राम किसी बाहरी प्रकाशक का है। उसे आपकी कुंजियाँ नहीं मिलतीं।",
        },
        {
          title: "प्रोजेक्ट के लिए समन्वयक मोड (प्रायोगिक)",
          body: "एक एजेंट प्रोजेक्ट के काम की योजना बनाता है और उसके हिस्से दूसरे एजेंटों और मॉडलों को देता है, हर एक अपनी अलग चैट में।",
          detail: "सवाल और मंज़ूरियाँ आपको सही चैट में मिलती हैं, और आप पूरे प्रोजेक्ट को कभी भी रोक या बंद कर सकते हैं। यह तब तक काम करता है जब तक यह कंप्यूटर चालू है।",
        },
        {
          title: "गतिविधि और सुधार",
          body: "गतिविधि छोटे कार्डों में दिखाती है कि प्रोजेक्ट के एजेंट क्या कर रहे हैं।",
          detail: "साइडबार में बातचीत का घूमना उसका काम खत्म होते ही रुक जाता है, भले ही आप किसी दूसरी चैट में हों।",
        },
      ],
    },
    id: {
      headline: "Lebih banyak agen, satu tempat untuk menghubungkannya",
      summary: "Koneksi di Pengaturan, pilihan model Otomatis, dan Mode koordinator untuk proyek.",
      sections: [
        {
          title: "Semua koneksimu di satu tempat",
          body: "Pengaturan kini punya halaman Koneksi baru, tempat kamu menambahkan dan memeriksa agen, kunci, dan layanan cloud milikmu.",
          detail: "Setiap koneksi menyimpan model dan pengaturannya sendiri. Jika sebuah koneksi tidak bisa memulai tugas, pesannya memintamu membuka Koneksi untuk memperbaikinya.",
        },
        {
          title: "Pilihan model Otomatis",
          body: "Pilih Otomatis dan setiap agen memakai model yang direkomendasikannya, jadi kamu tidak perlu memilih setiap kali.",
          detail: "Kamu tetap bisa memilih model tertentu untuk obrolan apa pun.",
        },
        {
          title: "Lebih banyak agen dari katalog publik",
          body: "Tambahkan agen lain dari Katalog agen publik, langsung dari Koneksi.",
          detail: "Sebelum memasang, Codevalanche memberi tahu bahwa program itu berasal dari penerbit pihak ketiga. Program itu tidak menerima kuncimu.",
        },
        {
          title: "Mode koordinator untuk proyek (eksperimental)",
          body: "Satu agen merencanakan pekerjaan proyek dan membagikan bagian-bagiannya ke agen dan model lain, masing-masing di obrolannya sendiri.",
          detail: "Pertanyaan dan persetujuan sampai kepadamu di obrolan yang tepat, dan kamu bisa menjeda atau menghentikan seluruh proyek kapan saja. Ini berjalan selama komputer ini menyala.",
        },
        {
          title: "Aktivitas dan perbaikan",
          body: "Aktivitas menampilkan apa yang dikerjakan agen proyek dalam kartu singkat.",
          detail: "Percakapan di bilah samping berhenti berputar begitu tugasnya selesai, meskipun kamu sedang berada di obrolan lain.",
        },
      ],
    },
    it: {
      headline: "Più agenti, un solo posto per collegarli",
      summary: "Connessioni nelle Impostazioni, scelta automatica del modello e modalità coordinatore per i progetti.",
      sections: [
        {
          title: "Tutte le tue connessioni in un unico posto",
          body: "Le Impostazioni hanno una nuova pagina Connessioni, dove aggiungi e verifichi i tuoi agenti, le chiavi e i servizi cloud.",
          detail: "Ogni connessione conserva i propri modelli e le proprie impostazioni. Se una connessione non riesce ad avviare un’attività, il messaggio ti dice di aprire Connessioni per sistemarla.",
        },
        {
          title: "Scelta automatica del modello",
          body: "Scegli Automatico e ogni agente usa il modello che consiglia, così non devi sceglierne uno ogni volta.",
          detail: "Puoi sempre scegliere un modello preciso per qualsiasi chat.",
        },
        {
          title: "Più agenti dal catalogo pubblico",
          body: "Aggiungi altri agenti dal Catalogo pubblico degli agenti, direttamente da Connessioni.",
          detail: "Prima dell’installazione, Codevalanche ti avvisa che il programma proviene da un editore esterno. Il programma non riceve le tue chiavi.",
        },
        {
          title: "Modalità coordinatore per i progetti (sperimentale)",
          body: "Un agente pianifica il lavoro del progetto e ne affida delle parti ad altri agenti e modelli, ognuno nella propria chat.",
          detail: "Domande e approvazioni ti arrivano nella chat giusta e puoi mettere in pausa o fermare l’intero progetto in qualsiasi momento. Funziona finché questo computer è acceso.",
        },
        {
          title: "Attività e correzioni",
          body: "Attività mostra, in brevi schede, cosa fanno gli agenti del progetto.",
          detail: "Una conversazione nella barra laterale smette di girare non appena la sua attività finisce, anche se eri in un’altra chat.",
        },
      ],
    },
    ja: {
      headline: "エージェントが増え、接続は一か所に",
      summary: "設定の「接続」、モデルの自動選択、プロジェクト向けのコーディネーターモード。",
      sections: [
        {
          title: "すべての接続を一か所に",
          body: "設定に新しい「接続」ページができました。エージェント、キー、クラウドサービスをここで追加・確認できます。",
          detail: "接続ごとに、それぞれのモデルと設定が保たれます。接続がタスクを開始できないときは、「接続」を開いて直すようメッセージが案内します。",
        },
        {
          title: "モデルの自動選択",
          body: "「自動」を選ぶと、各エージェントがおすすめのモデルを使うので、毎回モデルを選ぶ必要はありません。",
          detail: "どのチャットでも、引き続き特定のモデルを選べます。",
        },
        {
          title: "公開カタログからエージェントを追加",
          body: "「接続」から直接、「公開エージェントカタログ」のエージェントを追加できます。",
          detail: "インストールの前に、Codevalanche はそのプログラムが外部の発行元のものであることをお知らせします。プログラムにキーは渡されません。",
        },
        {
          title: "プロジェクト向けのコーディネーターモード（試験運用）",
          body: "1つのエージェントがプロジェクトの作業を計画し、その一部をほかのエージェントやモデルに任せます。それぞれ専用のチャットで動きます。",
          detail: "質問や承認は適切なチャットに届き、プロジェクト全体をいつでも一時停止・停止できます。このコンピューターの電源が入っている間に動作します。",
        },
        {
          title: "活動と修正",
          body: "活動に、プロジェクトのエージェントが行ったことが短いカードで表示されます。",
          detail: "別のチャットを見ていても、サイドバーの会話はタスクが終わるとすぐに回転が止まります。",
        },
      ],
    },
    ko: {
      headline: "더 많은 에이전트, 연결은 한곳에서",
      summary: "설정의 연결, 자동 모델 선택, 프로젝트용 코디네이터 모드.",
      sections: [
        {
          title: "모든 연결을 한곳에서",
          body: "설정에 새 연결 페이지가 생겼습니다. 여기에서 에이전트, 키, 클라우드 서비스를 추가하고 확인합니다.",
          detail: "각 연결은 자체 모델과 설정을 유지합니다. 연결이 작업을 시작할 수 없으면, 메시지가 연결을 열어 문제를 해결하도록 안내합니다.",
        },
        {
          title: "자동 모델 선택",
          body: "자동을 선택하면 각 에이전트가 추천하는 모델을 사용하므로, 매번 모델을 고를 필요가 없습니다.",
          detail: "어떤 채팅에서든 원하는 모델을 직접 고를 수도 있습니다.",
        },
        {
          title: "공개 카탈로그에서 더 많은 에이전트",
          body: "연결에서 바로 공개 에이전트 카탈로그의 에이전트를 추가할 수 있습니다.",
          detail: "설치하기 전에 Codevalanche가 이 프로그램이 외부 게시자의 것임을 알려 줍니다. 프로그램은 사용자의 키를 받지 않습니다.",
        },
        {
          title: "프로젝트용 코디네이터 모드(실험적)",
          body: "한 에이전트가 프로젝트 작업을 계획하고 일부를 다른 에이전트와 모델에게 맡깁니다. 각각은 자체 채팅에서 일합니다.",
          detail: "질문과 승인은 알맞은 채팅으로 전달되며, 언제든 프로젝트 전체를 일시 중지하거나 중지할 수 있습니다. 이 컴퓨터가 켜져 있는 동안 작동합니다.",
        },
        {
          title: "활동과 수정 사항",
          body: "활동에 프로젝트 에이전트가 하는 일이 짧은 카드로 표시됩니다.",
          detail: "다른 채팅에 있었더라도, 사이드바의 대화는 작업이 끝나는 즉시 회전을 멈춥니다.",
        },
      ],
    },
    "pt-BR": {
      headline: "Mais agentes e um só lugar para conectá-los",
      summary: "Conexões nas Configurações, escolha automática do modelo e modo coordenador para projetos.",
      sections: [
        {
          title: "Todas as suas conexões em um só lugar",
          body: "As Configurações têm uma nova página, Conexões, onde você adiciona e verifica seus agentes, chaves e serviços em nuvem.",
          detail: "Cada conexão mantém seus próprios modelos e configurações. Se uma conexão não conseguir iniciar uma tarefa, a mensagem indica que você abra Conexões para corrigir.",
        },
        {
          title: "Escolha automática do modelo",
          body: "Escolha Automático e cada agente usa o modelo que recomenda, assim você não precisa escolher um toda vez.",
          detail: "Você ainda pode escolher um modelo específico para qualquer conversa.",
        },
        {
          title: "Mais agentes do catálogo público",
          body: "Adicione mais agentes pelo Catálogo público de agentes, direto em Conexões.",
          detail: "Antes de instalar, o Codevalanche avisa que o programa vem de um editor externo. O programa não recebe suas chaves.",
        },
        {
          title: "Modo coordenador para projetos (experimental)",
          body: "Um agente planeja o trabalho do projeto e distribui partes dele para outros agentes e modelos, cada um em sua própria conversa.",
          detail: "Perguntas e aprovações chegam a você na conversa certa, e você pode pausar ou parar o projeto inteiro a qualquer momento. Funciona enquanto este computador estiver ligado.",
        },
        {
          title: "Atividade e correções",
          body: "Atividade mostra, em cartões curtos, o que os agentes do projeto fazem.",
          detail: "Uma conversa na barra lateral para de girar assim que a tarefa termina, mesmo que você estivesse em outra conversa.",
        },
      ],
    },
    ro: {
      headline: "Mai mulți agenți, un singur loc în care îi conectezi",
      summary: "Conexiuni AI în Setări, alegerea automată a modelului și Mod Coordonator pentru proiecte.",
      sections: [
        {
          title: "Toate conexiunile tale într-un singur loc",
          body: "În Setări există o pagină nouă, Conexiuni AI, unde îți adaugi și îți verifici agenții, cheile și serviciile din cloud.",
          detail: "Fiecare conexiune își păstrează modelele și setările ei. Dacă o conexiune nu poate porni o sarcină, mesajul îți spune să deschizi Conexiuni AI ca s-o repari.",
        },
        {
          title: "Alegerea automată a modelului",
          body: "Alegi Automat și fiecare agent folosește modelul pe care îl recomandă, ca să nu mai alegi unul de fiecare dată.",
          detail: "Poți în continuare să alegi un model anume pentru orice conversație.",
        },
        {
          title: "Mai mulți agenți din catalogul public",
          body: "Adaugi alți agenți din Catalogul public de agenți, direct din Conexiuni AI.",
          detail: "Înainte de instalare, Codevalanche îți spune că programul vine de la un autor extern. Programul nu primește cheile tale.",
        },
        {
          title: "Mod Coordonator pentru proiecte (experimental)",
          body: "Un agent planifică munca proiectului și dă părți din ea altor agenți și modele, fiecare în conversația lui.",
          detail: "Întrebările și aprobările ajung la tine în conversația potrivită și poți pune pe pauză sau opri tot proiectul oricând. Merge cât timp acest calculator este pornit.",
        },
        {
          title: "Activitate și reparații",
          body: "Activitate arată, în carduri scurte, ce fac agenții proiectului.",
          detail: "O conversație din bara laterală nu se mai învârte după ce sarcina ei s-a terminat, chiar dacă erai în altă conversație.",
        },
      ],
    },
    ru: {
      headline: "Больше агентов и одно место, чтобы их подключить",
      summary: "Подключения в настройках, автоматический выбор модели и режим координатора для проектов.",
      sections: [
        {
          title: "Все подключения в одном месте",
          body: "В настройках появилась новая страница «Подключения»: здесь вы добавляете и проверяете своих агентов, ключи и облачные сервисы.",
          detail: "У каждого подключения свои модели и настройки. Если подключение не может начать задачу, сообщение подскажет открыть «Подключения» и исправить это.",
        },
        {
          title: "Автоматический выбор модели",
          body: "Выберите «Автоматически», и каждый агент будет использовать рекомендуемую им модель — не нужно выбирать её каждый раз.",
          detail: "Для любого чата по-прежнему можно выбрать конкретную модель.",
        },
        {
          title: "Больше агентов из открытого каталога",
          body: "Добавляйте других агентов из «Открытого каталога агентов» прямо в «Подключениях».",
          detail: "Перед установкой Codevalanche предупреждает, что программа от стороннего издателя. Ваши ключи она не получает.",
        },
        {
          title: "Режим координатора для проектов (экспериментально)",
          body: "Один агент планирует работу над проектом и передаёт её части другим агентам и моделям, каждому в собственном чате.",
          detail: "Вопросы и запросы на одобрение приходят в нужный чат, а весь проект можно в любой момент приостановить или остановить. Работает, пока этот компьютер включён.",
        },
        {
          title: "Активность и исправления",
          body: "«Активность» показывает в коротких карточках, что делают агенты проекта.",
          detail: "Беседа на боковой панели перестаёт крутиться, как только её задача завершена, даже если вы были в другом чате.",
        },
      ],
    },
    ta: {
      headline: "கூடுதல் ஏஜென்ட்கள், அவற்றை இணைக்க ஒரே இடம்",
      summary: "அமைப்புகளில் இணைப்புகள், தானியங்கி மாடல் தேர்வு, புராஜெக்ட்களுக்கு ஒருங்கிணைப்பாளர் பயன்முறை.",
      sections: [
        {
          title: "உங்கள் எல்லா இணைப்புகளும் ஒரே இடத்தில்",
          body: "அமைப்புகளில் புதிய இணைப்புகள் பக்கம் உள்ளது; அங்கே உங்கள் ஏஜென்ட்கள், கீகள், கிளவுட் சேவைகளைச் சேர்த்துச் சரிபார்க்கலாம்.",
          detail: "ஒவ்வொரு இணைப்பும் அதன் சொந்த மாடல்களையும் அமைப்புகளையும் வைத்திருக்கிறது. ஓர் இணைப்பால் பணியைத் தொடங்க முடியாவிட்டால், அதைச் சரிசெய்ய இணைப்புகளைத் திறக்குமாறு செய்தி சொல்கிறது.",
        },
        {
          title: "தானியங்கி மாடல் தேர்வு",
          body: "தானியங்கி என்பதைத் தேர்ந்தெடுத்தால், ஒவ்வொரு ஏஜென்டும் அது பரிந்துரைக்கும் மாடலைப் பயன்படுத்துகிறது; ஒவ்வொரு முறையும் நீங்கள் தேர்ந்தெடுக்க வேண்டியதில்லை.",
          detail: "எந்த உரையாடலுக்கும் ஒரு குறிப்பிட்ட மாடலை நீங்கள் இப்போதும் தேர்ந்தெடுக்கலாம்.",
        },
        {
          title: "பொதுப் பட்டியலிலிருந்து கூடுதல் ஏஜென்ட்கள்",
          body: "பொது ஏஜென்ட் பட்டியலிலிருந்து கூடுதல் ஏஜென்ட்களை இணைப்புகளிலிருந்தே சேர்க்கவும்.",
          detail: "நிறுவும் முன், அந்த நிரல் மூன்றாம் தரப்பு வெளியீட்டாளரிடமிருந்து வருகிறது என்று Codevalanche சொல்கிறது. உங்கள் கீகள் அதற்குக் கிடைக்காது.",
        },
        {
          title: "புராஜெக்ட்களுக்கு ஒருங்கிணைப்பாளர் பயன்முறை (சோதனை நிலை)",
          body: "ஓர் ஏஜென்ட் புராஜெக்டின் வேலையைத் திட்டமிட்டு, அதன் பகுதிகளை மற்ற ஏஜென்ட்களுக்கும் மாடல்களுக்கும் ஒப்படைக்கிறது; ஒவ்வொன்றும் தனி உரையாடலில் இயங்குகிறது.",
          detail: "கேள்விகளும் ஒப்புதல்களும் சரியான உரையாடலில் உங்களை வந்தடைகின்றன; முழுப் புராஜெக்டையும் எப்போது வேண்டுமானாலும் இடைநிறுத்தலாம் அல்லது நிறுத்தலாம். இந்தக் கணினி இயங்கும் வரை இது வேலை செய்கிறது.",
        },
        {
          title: "செயல்பாடும் திருத்தங்களும்",
          body: "புராஜெக்ட் ஏஜென்ட்கள் என்ன செய்கின்றன என்பதைச் செயல்பாடு சிறு கார்டுகளாகக் காட்டுகிறது.",
          detail: "நீங்கள் வேறு உரையாடலில் இருந்தாலும், பணி முடிந்தவுடன் பக்கப்பட்டியில் உள்ள உரையாடல் சுழல்வதை நிறுத்துகிறது.",
        },
      ],
    },
    tr: {
      headline: "Daha fazla ajan, onları bağlamak için tek bir yer",
      summary: "Ayarlar’da Bağlantılar, otomatik model seçimi ve projeler için Koordinatör modu.",
      sections: [
        {
          title: "Tüm bağlantıların tek bir yerde",
          body: "Ayarlar’da yeni bir Bağlantılar sayfası var; ajanlarını, anahtarlarını ve bulut hizmetlerini burada ekler ve kontrol edersin.",
          detail: "Her bağlantı kendi modellerini ve ayarlarını korur. Bir bağlantı bir görevi başlatamazsa, mesaj sorunu düzeltmek için Bağlantılar’ı açmanı söyler.",
        },
        {
          title: "Otomatik model seçimi",
          body: "Otomatik’i seç; her ajan önerdiği modeli kullanır, böylece her seferinde model seçmen gerekmez.",
          detail: "Yine de her sohbet için belirli bir model seçebilirsin.",
        },
        {
          title: "Genel katalogdan daha fazla ajan",
          body: "Genel ajan kataloğundan başka ajanları doğrudan Bağlantılar’dan ekle.",
          detail: "Kurulumdan önce Codevalanche, programın üçüncü taraf bir yayıncıdan geldiğini söyler. Program anahtarlarını almaz.",
        },
        {
          title: "Projeler için Koordinatör modu (deneysel)",
          body: "Bir ajan projenin işini planlar ve bölümlerini diğer ajanlara ve modellere verir; her biri kendi sohbetinde çalışır.",
          detail: "Sorular ve onaylar sana doğru sohbette ulaşır, tüm projeyi istediğin an duraklatabilir veya durdurabilirsin. Bu bilgisayar açık olduğu sürece çalışır.",
        },
        {
          title: "Aktivite ve düzeltmeler",
          body: "Aktivite, proje ajanlarının ne yaptığını kısa kartlarla gösterir.",
          detail: "Kenar çubuğundaki bir sohbet, başka bir sohbette olsan bile, görevi biter bitmez dönmeyi bırakır.",
        },
      ],
    },
    vi: {
      headline: "Thêm tác nhân, một nơi để kết nối tất cả",
      summary: "Kết nối trong Cài đặt, chọn mô hình Tự động và Chế độ điều phối cho dự án.",
      sections: [
        {
          title: "Mọi kết nối ở một nơi",
          body: "Cài đặt có trang Kết nối mới, nơi bạn thêm và kiểm tra tác nhân, khóa và dịch vụ đám mây của mình.",
          detail: "Mỗi kết nối giữ mô hình và cài đặt riêng. Nếu một kết nối không thể bắt đầu tác vụ, thông báo sẽ nhắc bạn mở Kết nối để sửa.",
        },
        {
          title: "Chọn mô hình Tự động",
          body: "Chọn Tự động và mỗi tác nhân sẽ dùng mô hình mà nó đề xuất, nên bạn không cần chọn mỗi lần.",
          detail: "Bạn vẫn có thể chọn một mô hình cụ thể cho bất kỳ cuộc trò chuyện nào.",
        },
        {
          title: "Thêm tác nhân từ danh mục công khai",
          body: "Thêm tác nhân khác từ Danh mục tác nhân công khai, ngay trong Kết nối.",
          detail: "Trước khi cài đặt, Codevalanche cho bạn biết chương trình đến từ một nhà phát hành bên thứ ba. Chương trình không nhận khóa của bạn.",
        },
        {
          title: "Chế độ điều phối cho dự án (thử nghiệm)",
          body: "Một tác nhân lên kế hoạch cho công việc của dự án và giao từng phần cho các tác nhân và mô hình khác, mỗi phần trong cuộc trò chuyện riêng.",
          detail: "Câu hỏi và yêu cầu phê duyệt đến với bạn đúng cuộc trò chuyện, và bạn có thể tạm dừng hoặc dừng cả dự án bất cứ lúc nào. Chế độ này chạy khi máy tính này đang bật.",
        },
        {
          title: "Hoạt động và các bản sửa lỗi",
          body: "Hoạt động hiển thị việc các tác nhân của dự án làm, dưới dạng thẻ ngắn.",
          detail: "Một cuộc trò chuyện trong thanh bên ngừng xoay ngay khi tác vụ của nó kết thúc, kể cả khi bạn đang ở cuộc trò chuyện khác.",
        },
      ],
    },
    "zh-Hans": {
      headline: "更多智能体，一个地方统一连接",
      summary: "设置中的连接、自动选择模型，以及项目的协调者模式。",
      sections: [
        {
          title: "所有连接集中在一处",
          body: "设置中新增了连接页面，你可以在这里添加并检查你的智能体、密钥和云服务。",
          detail: "每个连接都保留自己的模型和设置。如果某个连接无法开始任务，消息会提示你打开连接进行修复。",
        },
        {
          title: "自动选择模型",
          body: "选择自动后，每个智能体都会使用它推荐的模型，你不必每次都挑选。",
          detail: "你仍然可以为任何对话选择特定的模型。",
        },
        {
          title: "从公共目录添加更多智能体",
          body: "直接在连接中，从公共智能体目录添加更多智能体。",
          detail: "安装前，Codevalanche 会告诉你该程序来自第三方发布者。该程序不会获得你的密钥。",
        },
        {
          title: "项目的协调者模式（实验性）",
          body: "由一个智能体规划项目工作，并把其中的部分交给其他智能体和模型，各自在自己的对话中进行。",
          detail: "问题和审批会出现在对应的对话中，你可以随时暂停或停止整个项目。只要这台电脑开着，它就会运行。",
        },
        {
          title: "活动与修复",
          body: "活动面板会用简短的卡片显示项目智能体所做的事。",
          detail: "即使你当时在另一个对话中，侧边栏中的对话也会在任务结束后立即停止转动。",
        },
      ],
    },
    "zh-Hant": {
      headline: "更多智慧體，一個地方統一連線",
      summary: "設定中的連線、自動選擇模型，以及專案的協調者模式。",
      sections: [
        {
          title: "所有連線集中在一處",
          body: "設定中新增了連線頁面，你可以在這裡新增並檢查你的智慧體、金鑰和雲端服務。",
          detail: "每個連線都會保留自己的模型和設定。如果某個連線無法開始任務，訊息會提示你開啟連線進行修正。",
        },
        {
          title: "自動選擇模型",
          body: "選擇自動後，每個智慧體都會使用它推薦的模型，你不必每次都挑選。",
          detail: "你仍然可以為任何對話選擇特定的模型。",
        },
        {
          title: "從公開目錄新增更多智慧體",
          body: "直接在連線中，從公開智慧體目錄新增更多智慧體。",
          detail: "安裝前，Codevalanche 會告訴你該程式來自第三方發行者。該程式不會取得你的金鑰。",
        },
        {
          title: "專案的協調者模式（實驗性）",
          body: "由一個智慧體規劃專案工作，並把其中的部分交給其他智慧體和模型，各自在自己的對話中進行。",
          detail: "問題和核准會出現在對應的對話中，你可以隨時暫停或停止整個專案。只要這台電腦開著，它就會運作。",
        },
        {
          title: "活動與修正",
          body: "活動面板會以簡短的卡片顯示專案智慧體所做的事。",
          detail: "即使你當時在另一個對話中，側邊欄中的對話也會在任務結束後立即停止轉動。",
        },
      ],
    },
  },
} as const satisfies CodevalancheDesktopWhatsNewNotes
