<#--
  Quick sign-in strip shared by the login and register pages. Providers render
  as labeled brand buttons in a stable order (google, apple, github, then any
  other configured broker). Only brokers the realm actually has enabled appear
  here - Keycloak's `social.providers` context already reflects operator truth.
-->
<#macro brandGlyph alias>
    <#switch alias>
        <#case "google">
            <svg viewBox="0 0 24 24" class="cr-social-svg" aria-hidden="true"><path fill="#4285F4" d="M23.52 12.27c0-.85-.08-1.66-.22-2.45H12v4.64h6.46a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.58-5.17 3.58-8.81Z"/><path fill="#34A853" d="M12 24c3.24 0 5.96-1.07 7.94-2.91l-3.88-3.01c-1.07.72-2.45 1.15-4.06 1.15-3.13 0-5.78-2.11-6.72-4.95H1.27v3.11A12 12 0 0 0 12 24Z"/><path fill="#FBBC05" d="M5.28 14.28a7.2 7.2 0 0 1 0-4.56V6.61H1.27a12 12 0 0 0 0 10.78l4.01-3.11Z"/><path fill="#EA4335" d="M12 4.77c1.76 0 3.34.61 4.59 1.8l3.44-3.44A11.97 11.97 0 0 0 12 0 12 12 0 0 0 1.27 6.61l4.01 3.11C6.22 6.88 8.87 4.77 12 4.77Z"/></svg>
            <#break>
        <#case "apple">
            <svg viewBox="0 0 24 24" class="cr-social-svg" aria-hidden="true"><path fill="currentColor" d="M16.68 12.79c.03 3.02 2.65 4.02 2.68 4.04-.02.07-.42 1.44-1.38 2.85-.83 1.22-1.7 2.44-3.06 2.46-1.34.03-1.77-.79-3.3-.79-1.53 0-2 .77-3.27.82-1.31.05-2.31-1.32-3.15-2.53C3.48 17.16 2.16 12.6 3.92 9.6a4.9 4.9 0 0 1 4.14-2.51c1.29-.02 2.51.87 3.3.87.79 0 2.27-1.07 3.83-.92.65.03 2.48.26 3.66 1.98-.1.06-2.19 1.28-2.17 3.77ZM14.16 5.4c.7-.85 1.17-2.02 1.04-3.19-1.01.04-2.22.67-2.95 1.51-.65.75-1.21 1.95-1.06 3.1 1.12.09 2.27-.57 2.97-1.42Z"/></svg>
            <#break>
        <#case "github">
            <svg viewBox="0 0 24 24" class="cr-social-svg" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.55 0-.27-.01-1.17-.02-2.12-3.2.7-3.87-1.36-3.87-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.19 1.76 1.19 1.03 1.75 2.69 1.25 3.34.95.1-.74.4-1.25.72-1.53-2.55-.29-5.23-1.28-5.23-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11.04 11.04 0 0 1 5.78 0c2.2-1.49 3.16-1.18 3.16-1.18.63 1.59.24 2.76.12 3.05.74.81 1.18 1.83 1.18 3.09 0 4.41-2.69 5.38-5.25 5.67.41.35.77 1.05.77 2.12 0 1.53-.01 2.76-.01 3.14 0 .3.2.67.8.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/></svg>
            <#break>
        <#default>
            <svg viewBox="0 0 24 24" class="cr-social-svg" aria-hidden="true"><path fill="currentColor" d="M12 1a5 5 0 0 0-5 5v3H6a3 3 0 0 0-3 3v7a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3v-7a3 3 0 0 0-3-3h-1V6a5 5 0 0 0-5-5Zm3 8H9V6a3 3 0 1 1 6 0v3Z"/></svg>
    </#switch>
</#macro>

<#macro quickSignIn providers>
    <#assign preferredOrder = ["google", "apple", "github"]>
    <div class="cr-quick">
        <div class="cr-quick-row">
            <#list preferredOrder as preferred>
                <#list providers as p>
                    <#if p.alias == preferred>
                        <a data-once-link data-disabled-class="cr-social-btn-disabled" id="social-${p.alias}"
                           class="cr-social-btn cr-social-${p.alias}" href="${p.loginUrl}"
                           aria-label="${p.displayName!p.alias}" title="${p.displayName!p.alias}">
                            <@brandGlyph alias=p.alias />
                            <span>${p.displayName!p.alias}</span>
                        </a>
                    </#if>
                </#list>
            </#list>
            <#list providers as p>
                <#if !preferredOrder?seq_contains(p.alias)>
                    <a data-once-link data-disabled-class="cr-social-btn-disabled" id="social-${p.alias}"
                       class="cr-social-btn" href="${p.loginUrl}"
                       aria-label="${p.displayName!p.alias}" title="${p.displayName!p.alias}">
                        <@brandGlyph alias=p.alias />
                        <span>${p.displayName!p.alias}</span>
                    </a>
                </#if>
            </#list>
        </div>
    </div>
</#macro>
