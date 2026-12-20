<#--
  Codevalanche auth shell. Every login-flow page renders inside this layout: brand
  compact wordmark, page heading, message area, form, then legal footer. Pages
  this theme does not override (error, info, update-password, ...) inherit the
  same shell through the base theme's macro contract, so the extra params keep
  base-compatible defaults.
-->
<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false showTagline=false descriptionKey="">
<!DOCTYPE html>
<html class="${properties.kcHtmlClass!}" lang="${lang}"<#if realm.internationalizationEnabled> dir="${(locale.rtl)?then('rtl','ltr')}"</#if>>

<head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />

    <#if properties.meta?has_content>
        <#list properties.meta?split(' ') as meta>
            <meta name="${meta?split('==')[0]}" content="${meta?split('==')[1]}"/>
        </#list>
    </#if>
    <title>${msg("codevalancheWelcomeTitle")}</title>
    <link rel="icon" type="image/svg+xml" href="${url.resourcesPath}/img/favicon.svg" />
    <#if properties.stylesCommon?has_content>
        <#list properties.stylesCommon?split(' ') as style>
            <link href="${url.resourcesCommonPath}/${style}" rel="stylesheet" />
        </#list>
    </#if>
    <#if properties.styles?has_content>
        <#list properties.styles?split(' ') as style>
            <link href="${url.resourcesPath}/${style}" rel="stylesheet" />
        </#list>
    </#if>
    <#if properties.scripts?has_content>
        <#list properties.scripts?split(' ') as script>
            <script src="${url.resourcesPath}/${script}" type="text/javascript" defer></script>
        </#list>
    </#if>
    <script type="importmap">
        {
            "imports": {
                "rfc4648": "${url.resourcesCommonPath}/vendor/rfc4648/rfc4648.js"
            }
        }
    </script>
    <#if scripts??>
        <#list scripts as script>
            <script src="${script}" type="text/javascript"></script>
        </#list>
    </#if>
    <script type="module">
        <#outputformat "JavaScript">
        import { startSessionPolling } from ${(url.resourcesPath + "/js/authChecker.js")?c};

        startSessionPolling(
            ${url.ssoLoginInOtherTabsUrl?c}
        );
        </#outputformat>
    </script>
    <script type="module">
        document.addEventListener("click", (event) => {
            const link = event.target.closest("a[data-once-link]");

            if (!link) {
                return;
            }

            if (link.getAttribute("aria-disabled") === "true") {
                event.preventDefault();
                return;
            }

            const { disabledClass } = link.dataset;

            if (disabledClass) {
                link.classList.add(...disabledClass.trim().split(/\s+/));
            }

            link.setAttribute("role", "link");
            link.setAttribute("aria-disabled", "true");
        });
    </script>
    <#if authenticationSession??>
        <script type="module">
            <#outputformat "JavaScript">
            import { checkAuthSession } from ${(url.resourcesPath + "/js/authChecker.js")?c};

            checkAuthSession(
                ${authenticationSession.authSessionIdHash?c}
            );
            </#outputformat>
        </script>
    </#if>
</head>

<body class="${properties.kcBodyClass!} ${bodyClass}" data-page-id="login-${pageId}">
<#-- Copy for behaviour that lives in JS stays in the message bundle, so the
     page has one source of truth for wording. Values are escaped as JSON. -->
<script type="application/json" id="cr-i18n">
{
  "passwordRules": {
    "title": "${msg('codevalanchePasswordRulesTitle')?js_string}",
    "length": "${msg('codevalanchePasswordRuleLength')?js_string}",
    "notEmail": "${msg('codevalanchePasswordRuleNotEmail')?js_string}",
    "notCommon": "${msg('codevalanchePasswordRuleNotCommon')?js_string}"
  }
}
</script>
<div class="cr-stage">
    <header class="cr-site-header">
        <a class="cr-wordmark" href="${properties.codevalancheHomeUrl!'https://codevalanche.com'}" aria-label="Codevalanche home">
            <img src="${url.resourcesPath}/img/codevalanche-mark.svg" alt="" width="42" height="26" />
            <span>Codevalanche</span>
        </a>
    </header>
    <div class="cr-layout">
        <div class="cr-panel">
    <main class="cr-card" role="main">
        <header class="cr-head">
            <h1 class="cr-page-title"><#nested "header"></h1>
            <#if descriptionKey?has_content>
                <p class="cr-tagline">${msg(descriptionKey)}</p>
            </#if>
        </header>

        <div class="cr-body-slot">
            <#-- App-initiated actions should not see warning messages about the need to complete the action during login. -->
            <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
                <div role="alert" class="${properties.kcAlertClass!} cr-alert-${message.type}">
                    <span class="${properties.kcAlertTitleClass!}">${kcSanitize(message.summary)?no_esc}</span>
                </div>
            </#if>

            <#nested "form">

            <#if auth?has_content && auth.showTryAnotherWayLink()>
                <form id="kc-select-try-another-way-form" action="${url.loginAction}" method="post">
                    <div class="${properties.kcFormGroupClass!}">
                        <input type="hidden" name="tryAnotherWay" value="on"/>
                        <a href="#" id="try-another-way" class="cr-link"
                           onclick="document.forms['kc-select-try-another-way-form'].requestSubmit();return false;">${msg("doTryAnotherWay")}</a>
                    </div>
                </form>
            </#if>

            <#nested "socialProviders">

            <#if displayInfo>
                <div id="kc-info" class="${properties.kcSignUpClass!}">
                    <div id="kc-info-wrapper" class="${properties.kcInfoAreaWrapperClass!}">
                        <#nested "info">
                    </div>
                </div>
            </#if>
        </div>
    </main>

    <footer class="cr-legal">
        <p class="cr-legal-terms">
            ${msg("codevalancheLegalIntro")}
            <a href="${properties.codevalancheTermsUrl!'https://radovar.com'}" target="_blank" rel="noreferrer noopener">${msg("codevalancheTermsLabel")}</a>
            ${msg("codevalancheLegalAnd")}
            <a href="${properties.codevalanchePrivacyUrl!'https://radovar.com'}" target="_blank" rel="noreferrer noopener">${msg("codevalanchePrivacyLabel")}</a>
        </p>
        <p class="cr-legal-copy">
            copyright &copy; ${.now?string('yyyy')}
            <span class="cr-legal-dot" aria-hidden="true"></span>
            ${msg("codevalanchePoweredBy")} <a href="${properties.codevalancheCompanyUrl!'https://radovar.com'}" target="_blank" rel="noreferrer noopener">Radovar</a>
        </p>
    </footer>
        </div>
    </div>
</div>
</body>
</html>
</#macro>
