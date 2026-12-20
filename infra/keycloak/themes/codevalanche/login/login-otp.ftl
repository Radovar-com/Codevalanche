<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('totp'); section>
    <#if section="header">
        ${msg("codevalancheOtpTitle")}
    <#elseif section="form">
        <p class="cr-instruction cr-instruction-muted">${msg("codevalancheOtpIntro")}</p>
        <form id="kc-otp-login-form" class="cr-form" onsubmit="login.disabled = true; return true;"
              action="${url.loginAction}" method="post">
            <#if otpLogin.userOtpCredentials?size gt 1>
                <div class="${properties.kcFormGroupClass!}">
                    <span class="${properties.kcLabelClass!}">${msg("codevalancheOtpChooseDevice")}</span>
                    <div class="cr-otp-devices">
                        <#list otpLogin.userOtpCredentials as otpCredential>
                            <label class="cr-otp-device" for="kc-otp-credential-${otpCredential?index}">
                                <input id="kc-otp-credential-${otpCredential?index}" type="radio" name="selectedCredentialId"
                                       class="${properties.kcCheckboxInputClass!}" value="${otpCredential.id}"
                                       <#if otpCredential.id == otpLogin.selectedCredentialId>checked="checked"</#if>>
                                <span>${otpCredential.userLabel}</span>
                            </label>
                        </#list>
                    </div>
                </div>
            </#if>

            <div class="${properties.kcFormGroupClass!}">
                <label for="otp" class="${properties.kcLabelClass!}">${msg("loginOtpOneTime")}</label>
                <input id="otp" name="otp" autocomplete="one-time-code" type="text" class="cr-input cr-input-code"
                       inputmode="numeric" pattern="[0-9]*" maxlength="8" placeholder="000000"
                       autofocus aria-invalid="<#if messagesPerField.existsError('totp')>true</#if>" dir="ltr" />
                <#if messagesPerField.existsError('totp')>
                    <span id="input-error-otp-code" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('totp'))?no_esc}
                    </span>
                </#if>
            </div>

            <div id="kc-form-buttons" class="cr-actions">
                <button class="cr-btn cr-btn-primary cr-btn-block" name="login" id="kc-login" type="submit">${msg("doLogIn")}</button>
            </div>
        </form>
        <div class="cr-switch-line">
            <a class="cr-link" href="${url.loginRestartFlowUrl}">${msg("codevalancheOtpBackToSignIn")}</a>
        </div>
    </#if>
</@layout.registrationLayout>
