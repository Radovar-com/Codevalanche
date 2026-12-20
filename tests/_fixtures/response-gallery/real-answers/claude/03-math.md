## The Quadratic Formula

A quadratic equation has the form $ax^2 + bx + c = 0$ with $a \neq 0$. The quadratic formula gives its solutions directly from the coefficients $a$, $b$, and $c$. The expression under the square root, $b^2 - 4ac$, is called the **discriminant**:

- If it is positive, there are two distinct real roots.
- If it is zero, there is one repeated real root.
- If it is negative, there are two complex conjugate roots.

### Derivation (completing the square)

Start with the general equation and divide through by $a$:

$$
ax^2 + bx + c = 0 \quad\Longrightarrow\quad x^2 + \frac{b}{a}x + \frac{c}{a} = 0
$$

Move the constant term to the right:

$$
x^2 + \frac{b}{a}x = -\frac{c}{a}
$$

Add $\left(\frac{b}{2a}\right)^2$ to both sides to complete the square:

$$
x^2 + \frac{b}{a}x + \frac{b^2}{4a^2} = \frac{b^2}{4a^2} - \frac{c}{a}
$$

Factor the left side and combine the right side over a common denominator:

$$
\left(x + \frac{b}{2a}\right)^2 = \frac{b^2 - 4ac}{4a^2}
$$

Take the square root of both sides:

$$
x + \frac{b}{2a} = \pm\frac{\sqrt{b^2 - 4ac}}{2a}
$$

Solve for $x$:

$$
x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}
$$

## A 2×2 Matrix Determinant

For a $2 \times 2$ matrix, the determinant is the product of the main diagonal minus the product of the off-diagonal:

$$
\det\begin{pmatrix} a & b \\ c & d \end{pmatrix} = ad - bc
$$

For example:

$$
\det\begin{pmatrix} 3 & 2 \\ 1 & 4 \end{pmatrix} = (3)(4) - (2)(1) = 10
$$

## A Definite Integral

Using the power rule and the Fundamental Theorem of Calculus:

$$
\int_0^2 x^2 \, dx = \left[\frac{x^3}{3}\right]_0^2 = \frac{8}{3} - 0 = \frac{8}{3}
$$

## Euler's Identity

Euler's identity, $e^{i\pi} + 1 = 0$, links five fundamental constants: $e$, $i$, $\pi$, $1$, and $0$. It follows from Euler's formula $e^{i\theta} = \cos\theta + i\sin\theta$ evaluated at $\theta = \pi$.

## A Price Example

Suppose a notebook costs \$5 and a pen set costs \$10. If you buy one of each, you spend \$15 in total. If you have a \$20 bill, you get \$5 back in change.
