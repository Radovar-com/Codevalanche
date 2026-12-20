<#import "template.ftl" as layout>
<#assign redundantNotice = message?? && message.type == "warning" && message.summary == msg("verifyEmailMessage")>
<@layout.registrationLayout displayInfo=true displayMessage=!redundantNotice; section>
    <#if section = "header">
        ${msg("emailVerifyTitle")}
    <#elseif section = "form">
        <div class="cr-verify">
            <p class="cr-instruction">
                <#if verifyEmail??>
                    ${msg("codevalancheVerifyIntro")} <strong>${verifyEmail}</strong>.
                <#else>
                    ${msg("codevalancheVerifyIntro")} <strong>${user.email}</strong>.
                </#if>
            </p>
        </div>
        <#if isAppInitiatedAction??>
            <form id="kc-verify-email-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
                <div id="kc-form-buttons" class="cr-actions">
                    <#if verifyEmail??>
                        <button class="cr-btn cr-btn-surface cr-btn-block" type="submit">${msg("emailVerifyResend")}</button>
                    <#else>
                        <button class="cr-btn cr-btn-primary cr-btn-block" type="submit">${msg("emailVerifySend")}</button>
                    </#if>
                    <button class="cr-btn cr-btn-ghost cr-btn-block" type="submit" name="cancel-aia" value="true" formnovalidate>${msg("doCancel")}</button>
                </div>
            </form>
        </#if>
    <#elseif section = "info">
        <#if !isAppInitiatedAction??>
            <p class="cr-instruction cr-instruction-muted">
                ${msg("emailVerifyInstruction2")}
                <a class="cr-link" href="${url.loginAction}">${msg("doClickHere")}</a> ${msg("emailVerifyInstruction3")}
            </p>
        </#if>
    </#if>
</@layout.registrationLayout>
