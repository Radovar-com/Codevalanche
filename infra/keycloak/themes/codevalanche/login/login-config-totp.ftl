<#import "template.ftl" as layout>
<#import "password-commons.ftl" as passwordCommons>
<@layout.registrationLayout displayRequiredFields=false displayMessage=!messagesPerField.existsError('totp','userLabel'); section>
    <#if section="header">
        ${msg("codevalancheTotpSetupTitle")}
    <#elseif section="form">
        <p class="cr-instruction cr-instruction-muted">${msg("codevalancheTotpSetupIntro")}</p>

        <#if mode?? && mode = "manual">
            <div class="cr-totp-secret">
                <span class="cr-totp-secret-label">${msg("codevalancheTotpManualKey")}</span>
                <code id="kc-totp-secret-key" class="cr-totp-secret-value">${totp.totpSecretEncoded}</code>
                <a href="${totp.qrUrl}" id="mode-barcode" class="cr-link">${msg("loginTotpScanBarcode")}</a>
            </div>
        <#else>
            <div class="cr-totp-qr">
                <img id="kc-totp-secret-qr-code" src="data:image/png;base64, ${totp.totpSecretQrCode}" alt="${msg("codevalancheTotpQrAlt")}" />
                <a href="${totp.manualUrl}" id="mode-manual" class="cr-link">${msg("loginTotpUnableToScan")}</a>
            </div>
        </#if>

        <form action="${url.loginAction}" class="cr-form" id="kc-totp-settings-form" method="post">
            <div class="${properties.kcFormGroupClass!}">
                <label for="totp" class="${properties.kcLabelClass!}">${msg("authenticatorCode")}</label>
                <input type="text" id="totp" name="totp" autocomplete="one-time-code" class="cr-input cr-input-code"
                       placeholder="000000" maxlength="8" pattern="[0-9]*" autofocus
                       aria-invalid="<#if messagesPerField.existsError('totp')>true</#if>" inputmode="numeric" dir="ltr" />
                <#if messagesPerField.existsError('totp')>
                    <span id="input-error-otp-code" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('totp'))?no_esc}
                    </span>
                </#if>
                <input type="hidden" id="totpSecret" name="totpSecret" value="${totp.totpSecret}" />
                <#if mode??><input type="hidden" id="mode" name="mode" value="${mode}"/></#if>
            </div>

            <div class="${properties.kcFormGroupClass!}">
                <label for="userLabel" class="${properties.kcLabelClass!}">${msg("loginTotpDeviceName")}</label>
                <input type="text" class="cr-input" id="userLabel" name="userLabel" autocomplete="off"
                       placeholder="${msg("codevalancheTotpDevicePlaceholder")}"
                       aria-invalid="<#if messagesPerField.existsError('userLabel')>true</#if>" dir="ltr" />
                <#if messagesPerField.existsError('userLabel')>
                    <span id="input-error-otp-label" class="${properties.kcInputErrorMessageClass!}" aria-live="polite">
                        ${kcSanitize(messagesPerField.get('userLabel'))?no_esc}
                    </span>
                </#if>
            </div>

            <div class="cr-row cr-row-loose">
                <@passwordCommons.logoutOtherSessions/>
            </div>

            <div id="kc-form-buttons" class="cr-actions">
                <#if isAppInitiatedAction??>
                    <button type="submit" class="cr-btn cr-btn-primary cr-btn-block" id="saveTOTPBtn">${msg("codevalancheTotpActivate")}</button>
                    <button type="submit" class="cr-btn cr-btn-ghost cr-btn-block" id="cancelTOTPBtn" name="cancel-aia" value="true">${msg("doCancel")}</button>
                <#else>
                    <button type="submit" class="cr-btn cr-btn-primary cr-btn-block" id="saveTOTPBtn">${msg("codevalancheTotpActivate")}</button>
                </#if>
            </div>
        </form>
    </#if>
</@layout.registrationLayout>
