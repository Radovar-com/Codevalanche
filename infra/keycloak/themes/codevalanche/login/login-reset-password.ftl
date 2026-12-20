<#import "template.ftl" as layout>
<@layout.registrationLayout displayInfo=true displayMessage=!messagesPerField.existsError('username'); section>
    <#if section = "header">
        ${msg("emailForgotTitle")}
    <#elseif section = "form">
        <p class="cr-instruction">${msg("codevalancheResetIntro")}</p>
        <form id="kc-reset-password-form" class="${properties.kcFormClass!}" action="${url.loginAction}" method="post">
            <div class="${properties.kcFormGroupClass!}">
                <label for="username" class="${properties.kcLabelClass!}"><#if !realm.loginWithEmailAllowed>${msg("username")}<#elseif !realm.registrationEmailAsUsername>${msg("usernameOrEmail")}<#else>${msg("email")}</#if></label>
                <input type="text" id="username" name="username" class="${properties.kcInputClass!}" placeholder="${msg("email")}" autofocus
                       value="${(auth.attemptedUsername!'')}" aria-invalid="<#if messagesPerField.existsError('username')>true</#if>" dir="ltr"/>
                <#if messagesPerField.existsError('username')>
                    <span id="input-error-username" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('username'))?no_esc}
                    </span>
                </#if>
            </div>
            <div id="kc-form-buttons" class="cr-actions">
                <button class="cr-btn cr-btn-primary cr-btn-block" type="submit">${msg("codevalancheSendResetLink")}</button>
            </div>
        </form>
        <div class="cr-switch-line">
            <a class="cr-link" href="${url.loginUrl}">${msg("backToLogin")}</a>
        </div>
    <#elseif section = "info">
        <#if realm.duplicateEmailsAllowed>
            <p class="cr-instruction cr-instruction-muted">${msg("emailInstructionUsername")}</p>
        <#else>
            <p class="cr-instruction cr-instruction-muted">${msg("codevalancheResetPrivacy")}</p>
        </#if>
    </#if>
</@layout.registrationLayout>
